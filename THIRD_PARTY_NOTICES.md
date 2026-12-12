# Third-Party Notices

This repository contains and integrates third-party open-source software components governed by their own licenses. The Business Source License 1.1 (BSL 1.1) terms in [LICENSE](LICENSE) apply to IM.codes original work and do not alter or restrict your rights under the respective third-party open-source licenses below.

## Integrated Components

### Collabora Online (CODE)
- **Project:** [Collabora Online](https://github.com/CollaboraOnline/online)
- **Source Mirror:** [Collabora Online Source Mirror](https://github.com/CollaboraOnline/online.mirror) (Gerrit upstream: `https://gerrit.libreoffice.org/c/online`)
- **License:** [Mozilla Public License 2.0 (MPL-2.0)](https://www.mozilla.org/en-US/MPL/2.0/)
- **Usage:** Integrated for online collaborative document viewing and editing (Collabora Online / CODE container service).
- **Modified Source Disclosure (MPL-2.0 §3):** When custom branding or UI override files (such as `deploy/collabora/branding-custom.css` and `deploy/collabora/branding-custom.js`) are distributed with deployments, such modifications are made available under MPL-2.0 in the IM.codes repository per MPL-2.0 Section 3.

### iOfficeAI/OfficeCLI
- **Project:** [iOfficeAI/OfficeCLI](https://github.com/iOfficeAI/OfficeCLI)
- **License:** [Apache License 2.0 (Apache-2.0)](https://www.apache.org/licenses/LICENSE-2.0)
- **Notice Attribution:** [NOTICE](https://raw.githubusercontent.com/iOfficeAI/OfficeCLI/main/NOTICE)
- **Usage:** Server-side CLI tool for unified OOXML document conversion, editing, and programmatic batch processing.
- **Distribution Compliance (Apache-2.0 §4):** When distributed or bundled as a server-side CLI tool, distributions must include a copy of the Apache-2.0 license and the upstream NOTICE file per Apache License 2.0 Section 4.

### Open Computer Use
- **Project:** [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use)
- **Author:** Leo ([iFurySt](https://github.com/iFurySt))
- **License:** [MIT License (MIT)](https://github.com/iFurySt/open-codex-computer-use/blob/main/LICENSE)
- **Usage:** Integrated into the cross-platform desktop-app Computer Use path (`open-computer-use` package and bundled helper). Credit goes to Leo / Open Computer Use for this capability.

### ONLYOFFICE Docs (Optional On-Premises Integration)
- **Project:** [ONLYOFFICE Document Server](https://github.com/ONLYOFFICE/DocumentServer)
- **License:** [AGPL-3.0 / Commercial](https://github.com/ONLYOFFICE/DocumentServer/blob/master/LICENSE)
- **Usage:** Supported as an optional on-premises / self-hosted document server integration. ONLYOFFICE is not bundled into IM.codes distribution binaries.

## Package Dependencies

Additional open-source dependencies (such as Node.js/npm libraries in [package.json](package.json), [server/package.json](server/package.json), [web/package.json](web/package.json), and [apps/pc-app/package.json](apps/pc-app/package.json), as well as bundled runtime components documented in platform distribution notices) remain subject to their respective upstream open-source licenses (MIT, Apache-2.0, ISC, BSD, etc.).
