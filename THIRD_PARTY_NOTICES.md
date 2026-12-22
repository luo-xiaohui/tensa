# Third-Party Notices

Prebuilt release archives of **Tensa** bundle third-party open-source JavaScript packages under permissive licenses (MIT, ISC, BSD-2-Clause, BSD-3-Clause, and Apache-2.0). Their licenses and attributions are summarized below; exact resolved versions are recorded in `package-lock.json`.

## Direct Dependencies

- **@modelcontextprotocol/sdk** — MIT License (Anthropic / Model Context Protocol contributors)
- **@modelcontextprotocol/ext-apps** — MIT License (Model Context Protocol contributors)
- **react** & **react-dom** — MIT License (Meta Platforms, Inc. and affiliates)
- **smol-toml** — MIT / BSD-3-Clause License (Cynthia / smol-toml contributors)
- **zod** — MIT License (Colin McDonnell)

## Transitive Bundled Dependencies by Non-MIT License

### Apache-2.0
- `@modelcontextprotocol/client`
- `@modelcontextprotocol/core`
- `@opentelemetry/api`

Licensed under the Apache License, Version 2.0 (the "License"); you may not use these files except in compliance with the License. You may obtain a copy of the License at <https://www.apache.org/licenses/LICENSE-2.0>.

### BSD-3-Clause
- `fast-uri`
- `qs`
- `smol-toml`

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the BSD 3-Clause conditions (retention of copyright notice, disclaimer of warranty, and non-endorsement clause) are met.

### BSD-2-Clause
- `json-schema-typed`

### ISC
- `inherits`, `isexe`, `once`, `setprototypeof`, `which`, `wrappy`, `zod-to-json-schema`

### MIT
All remaining transitive runtime dependencies bundled from `package-lock.json` (`hono`, `@hono/node-server`, `express`, `ajv`, `jose`, `eventsource-parser`, `iconv-lite`, `scheduler`, and supporting utilities) are distributed under the MIT License.
