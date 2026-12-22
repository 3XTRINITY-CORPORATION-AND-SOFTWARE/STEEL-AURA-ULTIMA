# media-bank

In-memory media catalog with content-addressed SHA-256 integrity.

- Audio: `wav`, `mp3`. Video: `mp4` at 480p–4K height and 25–60 fps.
- Public methods return result objects and do not throw on bad input.
- Verify-on-read fails closed on a digest mismatch.
- Storage is an injected sink (`MemorySink` by default). No filesystem writes.
- Assets are bound to a memory-bank id and grouped into partitions.
- A retain/evict policy supports `lru`, `fifo`, and `none`.

See `../../contracts/MEDIA.md`.
