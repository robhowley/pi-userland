# Marked browser lexer

`marked-18.0.11.umd` is the unmodified `lib/marked.umd.js` from the npm package
[`marked@18.0.11`](https://registry.npmjs.org/marked/-/marked-18.0.11.tgz).
SHA-256: `69451c8541c9c1e7a4bf3ffc6f73c4d89633de92bfbe3e484dfe182ef8091f88`.
`marked-LICENSE` is the upstream MIT license (including its notices).

Troutline serves this pinned file with `chat-markdown.js` from the board's own
origin. This keeps the standalone launcher and packaged board independent of
Pi's dependencies and avoids any CDN or install-time browser build. Troutline
uses Marked's tokens, not its HTML renderer. When updating the pin, check the
transcript fixtures, especially GFM table boundaries and the untouched source
for malformed rows.
