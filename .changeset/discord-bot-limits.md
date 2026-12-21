---
"@ryzome-ai/discord-ryzome": patch
---

Harden the Discord bot before a first real install: limits per member and per server on `/story new` and `/save`, three file saves at a time, each signed request accepted once, request bodies capped at 64 KiB, links to IP addresses and single-label hosts refused, and a refusal to run as the root user.
