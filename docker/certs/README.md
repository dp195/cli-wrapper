Drop extra root CA certificates here (PEM, `*.crt`) before `docker build` if your network
inspects TLS (a corporate proxy that re-signs HTTPS). They're added to the image's trust
store for apt, npm, node (claude) and codex. Nothing here is needed on a normal network.
`*.crt` files in this folder are git-ignored.
