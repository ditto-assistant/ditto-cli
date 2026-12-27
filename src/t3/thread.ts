/**
 * One Ditto remote session backed by one T3 Code thread. T3 runs the agent,
 * owns the worktree, history and provider sign-in; this only starts turns,
 * follows them, stops them and passes questions to the person and back.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { HeadlessPrompt, HeadlessTurn } from "../remote/headless.js";
import type { PermissionMode } from "../remote/start.js";
import { type T3Client, T3Error, type T3ModelSelection, type T3Project } from "./client.js";

const MAX_RESPONSE = 65_536;
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
/** How long closing waits for a turn being stopped; T3 has to name the run first. */
const STOP_WAIT_MS = 4000;
const RECONNECT_DELAYS_MS = [250, 1000, 3000, 10_000, 20_000];

/** Ditto's permission modes in T3's words. T3's own default is full access, so always send one. */
export const T3_RUNTIME_MODES: Record<PermissionMode, string> = {
  default: "approval-required",
  acceptEdits: "auto-accept-edits",
  bypass: "full-access",
};

const APPROVAL_LABELS: Record<string, string> = {
  command: "running this command",
  "file-read": "reading this file",
  "file-change": "changing this file",
};

interface T3Run {
  id: string;
  ordinal: number;
  status: string;
  userMessageId: string;
}

interface T3Item {
  id: string;
  type: string;
  runId?: string | null;
  text?: string;
  title?: string | null;
  requestId?: string;
  prompt?: string;
  reason?: string;
  requestKind?: string;
  questions?: T3Question[];
  failure?: { message?: unknown };
}

interface T3Question {
  id: string;
  header?: string;
  question: string;
  options?: Array<{ label: string; value?: string }>;
  multiSelect?: boolean;
}

interface T3Request {
  id: string;
  kind: string;
  status: string;
}

export interface T3ThreadOptions {
  cwd: string;
  permissionMode: PermissionMode;
  /** `<provider instance>/<model>`; omitted uses the T3 project's default. */
  model?: string;
  /** Branch of a new worktree; T3 creates it. */
  worktree?: string;
  connect: () => Promise<T3Client>;
  /** Shows a question to the person; the returned function withdraws it. */
  ask: (prompt: HeadlessPrompt) => () => void;
  log: (line: string) => void;
  reconnectDelaysMs?: number[];
  stopWaitMs?: number;
}

interface ActiveTurn {
  messageId: string;
  runId?: string;
  stopRequested: boolean;
  exit: Promise<number>;
  settle: (outcome: { exitCode: number; response?: string; error?: string }) => void;
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(a) === real(b);
}

/** `<instance>/<model>`: model ids can contain slashes, instance ids cannot. */
export function parseT3Model(value: string): T3ModelSelection {
  const cut = value.indexOf("/");
  if (cut <= 0 || cut === value.length - 1) throw new T3Error("a T3 Code model is written <provider>/<model>, such as claudeAgent/claude-opus-5-6");
  return { instanceId: value.slice(0, cut), model: value.slice(cut + 1) };
}

interface T3Provider {
  instanceId: string;
  displayName?: string;
  enabled?: boolean;
  status?: string;
  auth?: { status?: string };
  models?: Array<{ slug: string }>;
}

/** The model a new thread starts with: the request's, the project's default, T3's default, else the first signed-in agent's. */
export function chooseT3Model(
  requested: string | undefined,
  project: Pick<T3Project, "defaultModelSelection">,
  config: { providers?: T3Provider[]; settings?: { defaultModelSelection?: T3ModelSelection | null } },
): T3ModelSelection {
  const providers = config.providers ?? [];
  const selection = requested ? parseT3Model(requested) : (project.defaultModelSelection ?? config.settings?.defaultModelSelection ?? undefined);
  if (selection) {
    const provider = providers.find((p) => p.instanceId === selection.instanceId);
    if (!provider || provider.enabled === false) throw new T3Error(`T3 Code has no agent "${selection.instanceId}" turned on`);
    if (provider.auth?.status === "unauthenticated") throw new T3Error(`${provider.displayName ?? provider.instanceId} is not signed in; sign in from T3 Code's settings`);
    return selection;
  }
  const ready = providers.find((p) => p.enabled !== false && p.status === "ready" && p.auth?.status !== "unauthenticated" && p.models?.length);
  if (!ready) throw new T3Error("no agent is signed in to T3 Code on this machine");
  return { instanceId: ready.instanceId, model: (ready.models as Array<{ slug: string }>)[0].slug };
}

export class T3Thread {
  private client?: T3Client;
  private connecting?: Promise<T3Client>;
  private threadId?: string;
  private readonly runs = new Map<string, T3Run>();
  private readonly items = new Map<string, T3Item>();
  private readonly requests = new Map<string, T3Request>();
  /** Answered here; T3's confirmation may still be on its way. */
  private readonly answered = new Set<string>();
  private asking?: { requestId: string; withdraw: () => void };
  private turn?: ActiveTurn;
  private closed = false;

  constructor(private readonly options: T3ThreadOptions) {}

  get id(): string | undefined {
    return this.threadId;
  }

  runTurn(text: string): HeadlessTurn {
    let response: string | undefined;
    let error: string | undefined;
    let settle: ActiveTurn["settle"] = () => undefined;
    const exit = new Promise<number>((resolve) => {
      settle = (outcome) => {
        if (this.turn !== turn) return;
        this.turn = undefined;
        this.withdraw();
        response = outcome.response;
        error = outcome.error;
        resolve(outcome.exitCode);
      };
    });
    const turn: ActiveTurn = { messageId: randomUUID(), stopRequested: false, exit, settle: (outcome) => settle(outcome) };
    this.turn = turn;
    void this.begin(turn, text).catch((err: unknown) => turn.settle({ exitCode: 1, error: message(err) }));
    return {
      exit,
      get response() { return response; },
      get error() { return error; },
      interrupt: () => {
        turn.stopRequested = true;
        void this.stopIfAsked();
      },
    };
  }

  /** Stops a running turn, then disconnects. The thread stays in T3 Code. */
  async close(): Promise<void> {
    if (this.closed) return;
    const turn = this.turn;
    if (turn) {
      turn.stopRequested = true;
      void this.stopIfAsked();
      // The run may not be known yet. Leaving now would let it go on unattended.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([turn.exit, new Promise((resolve) => { timer = setTimeout(resolve, this.options.stopWaitMs ?? STOP_WAIT_MS); })]);
      clearTimeout(timer);
    }
    this.closed = true;
    turn?.settle({ exitCode: 1, error: "T3 Code did not confirm the stop; the thread may still be running there" });
    this.withdraw();
    await this.client?.close();
  }

  private async begin(turn: ActiveTurn, text: string): Promise<void> {
    const client = await this.connected();
    if (turn.stopRequested) return turn.settle({ exitCode: 130 });
    if (this.threadId) {
      const busy = [...this.runs.values()].some((run) => !TERMINAL.has(run.status));
      await client.call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: randomUUID(),
        threadId: this.threadId,
        messageId: turn.messageId,
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: busy ? "queue_after_active" : "start_immediately" },
      });
      return;
    }
    const [project, config] = await Promise.all([this.project(client), client.call<Parameters<typeof chooseT3Model>[2]>("server.getConfig", {})]);
    const modelSelection = chooseT3Model(this.options.model, project, config);
    if (turn.stopRequested) return turn.settle({ exitCode: 130 });
    const launched = await client.call<{ threadId: string }>("orchestration.launchThread", {
      commandId: randomUUID(),
      projectId: project.id,
      title: (text.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, 80).trim() || "Ditto session",
      generateTitle: true,
      modelSelection,
      runtimeMode: T3_RUNTIME_MODES[this.options.permissionMode],
      interactionMode: "default",
      workspaceStrategy: this.options.worktree ? { type: "worktree", branch: this.options.worktree } : { type: "root" },
      initialMessage: { messageId: turn.messageId, text, attachments: [] },
    });
    this.threadId = launched.threadId;
    this.options.log(`T3 Code thread ${launched.threadId} started with ${modelSelection.instanceId}/${modelSelection.model}`);
    this.follow(client);
  }

  /** The T3 project for this folder, registered first when T3 does not have it. */
  private async project(client: T3Client): Promise<T3Project> {
    const find = async () => (await client.projects()).find((p) => samePath(p.workspaceRoot, this.options.cwd));
    const existing = await find();
    if (existing) return existing;
    await client.addProject(this.options.cwd);
    const added = await find();
    if (!added) throw new T3Error("T3 Code did not add this folder as a project");
    return added;
  }

  private connected(): Promise<T3Client> {
    // Never hand out a connection that is closing.
    if (this.client?.connected) return Promise.resolve(this.client);
    this.connecting ??= this.options.connect().then(
      async (client) => {
        this.connecting = undefined;
        if (this.closed) {
          await client.close();
          throw new T3Error("the session is closed");
        }
        this.client = client;
        void client.gone.then(() => this.onGone(client));
        if (this.threadId) this.follow(client);
        return client;
      },
      (err: unknown) => {
        this.connecting = undefined;
        throw err;
      },
    );
    return this.connecting;
  }

  /** T3 restarts (updates, crashes) keep the thread, so reconnect and read where the turn got to. */
  private async onGone(client: T3Client): Promise<void> {
    if (this.client === client) this.client = undefined;
    // Revokes the old session; the replacement signs in again.
    void client.close();
    if (this.closed || !this.turn) return;
    for (const delay of this.options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (this.closed || !this.turn) return;
      try {
        await this.connected();
        return;
      } catch {
        // T3 may still be starting.
      }
    }
    this.turn?.settle({ exitCode: 1, error: "lost the connection to T3 Code; the thread may still be running there" });
  }

  private follow(client: T3Client): void {
    let received = false;
    client
      .stream("orchestration.subscribeThread", { threadId: this.threadId }, (values) => {
        if (this.client !== client) return;
        received = true;
        for (const value of values) this.apply(value);
        this.update();
      })
      .then(
        () => "T3 Code stopped sending updates for this thread",
        (err: unknown) => {
          received = false;
          return message(err);
        },
      )
      .then((error) => {
        // A dropped socket is onGone's to repair.
        if (this.client !== client || !client.connected) return;
        // Without a subscription no turn on this client could ever finish.
        // Closing it reconnects a running turn, unless T3 refused the
        // subscription outright and would only do so again.
        if (!received) this.turn?.settle({ exitCode: 1, error });
        this.client = undefined;
        void client.close();
      },
      );
  }

  private apply(value: unknown): void {
    const item = value as {
      kind?: string;
      projection?: { runs?: T3Run[]; turnItems?: T3Item[]; runtimeRequests?: T3Request[] };
      event?: { type?: string; payload?: unknown };
    };
    if (item.kind === "snapshot") {
      for (const run of item.projection?.runs ?? []) this.runs.set(run.id, run);
      for (const entry of item.projection?.turnItems ?? []) this.items.set(entry.id, entry);
      this.requests.clear();
      for (const request of item.projection?.runtimeRequests ?? []) this.requests.set(request.id, request);
      return;
    }
    if (item.kind !== "event") return;
    const payload = item.event?.payload;
    switch (item.event?.type) {
      case "run.created":
      case "run.updated":
        this.runs.set((payload as T3Run).id, payload as T3Run);
        break;
      case "turn-item.updated":
        this.items.set((payload as T3Item).id, payload as T3Item);
        break;
      case "runtime-request.updated":
        this.requests.set((payload as T3Request).id, payload as T3Request);
        break;
    }
  }

  private update(): void {
    this.present();
    const turn = this.turn;
    if (!turn) return;
    const run = [...this.runs.values()].find((r) => r.userMessageId === turn.messageId);
    if (!run) return;
    turn.runId = run.id;
    void this.stopIfAsked();
    if (!TERMINAL.has(run.status)) return;
    const items = [...this.items.values()].filter((entry) => entry.runId === run.id);
    if (run.status === "completed") {
      const response = items.filter((entry) => entry.type === "assistant_message" && entry.text?.trim()).map((entry) => entry.text as string).join("\n\n").slice(0, MAX_RESPONSE);
      turn.settle({ exitCode: 0, ...(response ? { response } : {}) });
    } else if (run.status === "failed") {
      const failure = items.filter((entry) => entry.type === "error").pop()?.failure?.message;
      turn.settle({ exitCode: 1, error: typeof failure === "string" ? failure.slice(0, 500) : "the T3 Code turn failed" });
    } else {
      turn.settle({ exitCode: 130 });
    }
  }

  private stopping?: string;

  private async stopIfAsked(): Promise<void> {
    const turn = this.turn;
    if (!turn?.stopRequested || !turn.runId || !this.client || this.stopping === turn.runId) return;
    this.stopping = turn.runId;
    try {
      await this.client.call("orchestration.dispatchCommand", { type: "run.interrupt", commandId: randomUUID(), threadId: this.threadId, runId: turn.runId });
    } catch (err) {
      // Let Stop be pressed again.
      this.stopping = undefined;
      this.options.log(`could not stop the T3 Code turn: ${message(err)}`);
    }
  }

  /** Shows the oldest open request, one at a time, and withdraws one answered in T3. */
  private present(): void {
    if (this.asking && this.requests.get(this.asking.requestId)?.status !== "pending") this.withdraw();
    if (this.asking) return;
    for (const request of this.requests.values()) {
      if (request.status !== "pending" || this.answered.has(request.id)) continue;
      const item = [...this.items.values()].find((entry) => entry.requestId === request.id);
      // The request arrives just before the item that words it.
      if (!item) continue;
      if (item.type === "user_input_request" && item.questions?.length) this.askQuestions(request.id, item.questions, 0, {});
      else if (item.type === "approval_request") this.askApproval(request.id, item);
      else continue;
      return;
    }
  }

  private askApproval(requestId: string, item: T3Item): void {
    // T3 often names only the file or command, so say what is being allowed.
    const action = `Allow ${APPROVAL_LABELS[item.requestKind ?? ""] ?? "this action"}?`;
    const detail = [item.prompt ?? item.title, item.reason].filter((part): part is string => Boolean(part?.trim()));
    this.show(requestId, {
      kind: "permission",
      text: [action, ...detail].join("\n").slice(0, 4000),
      // One-time answers only: standing approvals are made in T3 Code itself.
      options: [{ id: "accept", label: "Allow once" }, { id: "decline", label: "Decline" }],
      answer: (decision) => this.respond(requestId, { decision }),
    });
  }

  private askQuestions(requestId: string, questions: T3Question[], index: number, answers: Record<string, unknown>): void {
    const question = questions[index];
    const options = (question.options ?? []).map((option) => ({ id: option.value ?? option.label, label: option.label }));
    this.show(requestId, {
      kind: options.length ? "choice" : "question",
      text: [question.header, question.question].filter(Boolean).join(": "),
      ...(options.length ? { options } : {}),
      answer: (value) => {
        const next = { ...answers, [question.id]: question.multiSelect ? [value] : value };
        if (index + 1 < questions.length) this.askQuestions(requestId, questions, index + 1, next);
        else this.respond(requestId, { answers: next });
      },
    });
  }

  private show(requestId: string, prompt: HeadlessPrompt): void {
    this.asking = { requestId, withdraw: this.options.ask(prompt) };
  }

  private withdraw(): void {
    const asking = this.asking;
    this.asking = undefined;
    asking?.withdraw();
  }

  private respond(requestId: string, fields: { decision: string } | { answers: Record<string, unknown> }): void {
    this.answered.add(requestId);
    this.asking = undefined;
    const send = async () => {
      const client = await this.connected();
      await client.call("orchestration.dispatchCommand", { type: "runtime-request.respond", commandId: randomUUID(), threadId: this.threadId, requestId, ...fields });
    };
    void send()
      .catch((err: unknown) => {
        // Not delivered: ask again rather than leave the agent waiting.
        this.answered.delete(requestId);
        this.options.log(`could not answer T3 Code: ${message(err)}`);
      })
      .then(() => this.present());
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
