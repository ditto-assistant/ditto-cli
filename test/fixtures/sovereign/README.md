# Sovereign space fixtures

`relay-pages.json` was recorded while the Ditto app's own encryption code, the
backend's own relay code and this CLI worked in one space on a throwaway
database. Its keys belong to no account and open nothing else.

- `connection`: the agent's connection file as `heyditto sovereign connect` made it.
- `checkCode`: what the app showed after it approved the agent.
- `approved`: all of the space, with a second agent in it.
- `rotated`: the space after the owner removed that second agent.
- `removed`: the relay's answer after the owner removed this agent too.
- `request`: a request signed by the backend's Go code, with the key `09` × 32.
