# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

📖 **[Guía de usuario completa en línea →](https://im.codes/guide/es.html)**

**Gestionar decenas de proyectos, tareas, dispositivos e IAs debería ser tan fácil como respirar.**

> Deja de chatear con una sola IA. Dirige una AI Force.<br>
> Un solo workbench: cada modelo y cada máquina bajo tu mando.<br>
> — IM.codes

IM.codes es un workbench **AI Agent IM** **autoalojado, de código disponible y completamente gratuito para uso personal**, diseñado para gestionar 5–10 proyectos en paralelo en varias máquinas — y **100% autoimpulsado** (construido, probado y entregado con el propio IM.codes). **Programar es solo un flujo más:** operaciones de servidores, Office Cloud Docs (`DOCX`/`XLSX`/`PPTX`), tareas programadas y **`Remote Computer Use (RCU)`** corren en el mismo ciclo. **Neutral y sin bloqueo de proveedor:** tu memoria, reglas, documentos y herramientas permanecen en tu infraestructura — cambia cualquier proveedor de IA tan fácil como cambiar de gasolinera. Convierte cualquier mini-PC o VPS económico en un **robot IA 24×7**: mientras esté en la Tierra, instala un **Nodo Controlado** en cualquier equipo para controlarlo mediante **Remote Computer Use (RCU)**. Se conecta directamente por **protocolos nativos SDK y ACP** con más de 18 motores de IA ([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy y más).

> **Nota:** Este archivo es una traducción. **El README en inglés (`../README.md`) es la versión canónica.** Si hay alguna diferencia, prevalece la versión en inglés.

> **Descargo:** Este es un proyecto personal de código disponible en desarrollo activo. No hay garantías, SLA ni promesas de estabilidad, seguridad o compatibilidad hacia atrás. Úsalo bajo tu propio riesgo.

## Míralo en acción

### 01 · Modo de Tareas Global y auditoría P0 multi-proveedor

Describe tu objetivo en el chat: la ventana principal descompone el trabajo, lanza sub-ventanas que comparten memoria en paralelo, detecta errores P0 reales mediante auditoría cruzada y solo entrega cuando pruebas y checks están en verde.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/01-global-task-mode-auto-loop.gif"><img src="../landing/media/01-global-task-mode-auto-loop.gif" width="100%" alt="Modo de Tareas Global y auditoría P0 multi-proveedor" /></a>
</p>

### 02 · Balanceo automático de cuota de 7 días entre servidores

Escanea automáticamente la cuota real de 7 días entre tus servidores y cuentas (incluso varios usuarios del SO en un mismo equipo), registra la topología aprobada en la Identidad de Proyecto y envía tareas nuevas al host con menor carga.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/02-multi-server-7d-quota-balance.gif"><img src="../landing/media/02-multi-server-7d-quota-balance.gif" width="100%" alt="Balanceo automático de cuota de 7 días entre servidores" /></a>
</p>

### 03 · Centro de mando móvil: Chats y tareas → Remote Computer Use (RCU) → Escritorio Remoto 4K

Olvídate del escritorio: (1) revisa todos los chats y tareas de cada máquina, (2) asigna y ejecuta **Remote Computer Use (RCU)** desde cualquier lugar y (3) abre **Escritorio Remoto 4K gratuito (`AIDesk`)** bajo demanda cuando necesites tocar una GUI real.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/03-phone-first-4k-rd-ocu.gif"><img src="../landing/media/03-phone-first-4k-rd-ocu.gif" width="100%" alt="Centro de mando móvil: Chats y tareas, Asignar y Escritorio Remoto 4K" /></a>
</p>

## Por qué IM.codes: 7 problemas reales de ingeniería resueltos

Cuando gestionas varios repositorios, máquinas y agentes de IA cada día, los wrappers de chat y las terminales SSH colapsan rápido. Estos son los 7 dolores reales que IM.codes resuelve en un solo workbench — para código, ops, documentos Office y automatización de escritorio:

### 1. 5–10 proyectos en paralelo se convierten en 30 ventanas caóticas
**Solución:** Indica tu meta en el chat: tu **Ventana Principal (Brain)** lee el contexto, descompone tareas y crea o reutiliza **sub-ventanas de primera clase que comparten memoria en vivo** (NO sub-agentes efímeros de caja negra con amnesia) para desarrollo y auditoría en paralelo. El **Modo de Tareas Global** actúa como panel de progreso y supervisión entre máquinas, mientras el **espacio de trabajo agregado multiservidor** reúne todos tus proyectos para **ver de un vistazo qué está ejecutándose, bloqueado o terminado**. Pestañas arrastrables, **Split View** nativo y **paneles anclables** sincronizados mantienen todo ordenado.

### 2. Memoria aislada, amnesia tras compactación y traspasos dolorosos
**Solución:** Solo la salida final `assistant.text` se convierte en memoria estructurada **problema → solución** (sin ruido de logs), indexada con embeddings locales multilingües y `pgvector` en servidor, con tarjetas visibles (motivo, relevancia, contador y último uso) sincronizadas entre **ventanas principales, sub-ventanas, proyectos, servidores y proveedores** (con sincronización cloud opcional y contexto compartido por workspace). **Identidades persistentes de nivel sistema en 4 niveles** (usuario / proyecto / sesión / par — nunca se compactan ni ignoran); recomendamos una ventana principal enfocada por proyecto. Incluye **`/handoff`** instantáneo, importación **BYOK** en un clic, MCP por chat y `npx skills add`. mientras la **lectura de historial entre máquinas** y el fijado de mensajes agilizan cada traspaso.

### 3. Servidores aislados, agentes sueltos y cuotas semanales desiguales
**Solución:** Mensajería nativa local y remota: usa **`imcodes send`** para despachar a cualquier ventana de la **máquina local** con `--callback` / `--callback-meta` / `--callback-doc` para callbacks externos (`--reply` es solo para sesiones internas), y **`collab_send`** entre servidores — con disyuntores de seguridad. El **balanceo automático de cuota de 7 días** y el **failover del Execution Pool** reparten el trabajo entre 18+ proveedores SDK nativos (cambia de proveedor tan fácil como de gasolinera, sin bloqueo, manteniendo **Remote Computer Use (RCU)** activo 24×7 desde cualquier mini-PC o VPS). Incluso en **una sola máquina**, puedes iniciar sesión con distintos usuarios del SO y diferentes cuentas para equilibrar cuotas. Conecta alertas y tareas periódicas mediante **sesiones Script** y **Cron autónomo** con zona horaria (`cron_create` / `cron_list` / `cron_update` / `cron_delete`, `cron_*_self`), añadiendo latidos de supervisión para lanzar tareas y descansar tranquilo.

### 4. Una IA calificándose a sí misma y choques en máquinas de prueba compartidas
**Solución:** Un Brain insignia descompone objetivos en Briefs con dependencias y checklists `[ ][ ]` (`pair_create`, `pair_task_update`), despachando **git worktrees** aislados con pares multi-proveedor **`Executor × Auditor`** hasta converger con veredictos `PASS` / `REWORK` (`pair_verdict`). **Configuración recomendada relajada:** Brain insignia (p. ej. **Antigravity** o **Claude**) + auditor independiente **Codex** (pudiendo el Brain reemplazar o pausar un auditor atascado si hace falta) — da la meta, tómate un café y deja que converja solo. Los **bloqueos de recursos compartidos** (`pair_resource_claim`) evitan colisiones en VMs, GPUs o directorios. Usa **Pair** para tareas diarias, **OpenSpec** guiado por especificaciones para proyectos largos y mesas redondas **Team** (`audit` / `review` / `discuss` / `brainstorm`, `@@all(config)`) para bloqueos complejos, junto con **Ejecución Supervisada** (`off` / `supervised` / `supervised_audit`).

### 5. Controlar IA y ordenadores en varias máquinas, incluso al otro lado del Pacífico
**Solución:** **Tu teléfono tiene todas las funciones del escritorio y es tu centro de mando diario — puedes olvidarte del ordenador:** **(1)** ve todos los chats y tareas de cada máquina, **(2)** asigna tareas y aprueba por voz o texto con **«Aprobar recomendado» desde la pantalla de bloqueo de iOS**, y **(3)** abre **Escritorio Remoto 4K gratuito (`AIDesk` / `AIDesk.to`)** bajo demanda con soporte táctil, ratón virtual y **Muro Desktop de hasta 16 equipos** (demo de 4 mosaicos). Todo se sincroniza en tiempo real con escritorio, web, iPad e **iPhone Duo / Plegable**, con **Apple Watch** como compañero de muñeca para no leídos, alertas y dictado rápido. Equipos detrás de NAT se registran con `imcodes-edge` (Rust) como **Nodos Controlados** sin IP pública ni VPN. Usa `^` / `^^(nodeId)` para `exec_remote`, archivos, **[`Remote Computer Use (RCU)`](https://github.com/im4codes/remote-computer-use)** (`computer_use_call`) con **árbol UI nativo y lotes multipaso** (evolucionado desde [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) de Leo, MIT) y navegador CDP loopback; P2P directo para `NAT1–NAT3` y relé automático para `NAT4`.

### 6. Revisar código, diffs de Git y vistas previas `localhost` lejos del escritorio
**Solución:** **Explorador de archivos y cambios Git** completo en móvil y web con árbol, subida/bajada, miniaturas en lightbox, diffs en color `+`/`-`, resaltado de sintaxis, vista HTML segura y refresco cada 5 s. La **vista previa `localhost` por túnel WebSocket** soporta HMR/hot-reload sin túneles externos. Incluye **reenvío de puertos TCP** (`port_forward_*`) y **actualizaciones OTA del daemon en un clic** para toda la flota.

### 7. Olvidar IPs de servidores, runbooks dispersos y riesgo al compartir con el equipo
**Solución:** Guarda **alias privados de hosts** e insértalos con `;` / `;;(name)` (sincronizados y resueltos fuera de banda) para no memorizar IPs nunca más. Centraliza especificaciones, runbooks y AI Skills junto al código con **Cloud Docs + ONLYOFFICE / Collabora Online (WOPI) + DocBuilder** (`&` en el chat y herramienta MCP `cloud_docs` para DOCX/XLSX/PPTX/Markdown dentro del mismo ciclo IA). Comparte equipos de desarrollo del equipo, Nodos Controlados, sesiones y documentos en tiempo real con roles **`viewer` / `participant`** y revocación en un clic, manteniendo los equipos personales aislados en grupos privados.

## Novedades (v1.2 · 2027-01)

- **Mini-Apps Runtime y Marcadores sincronizados (desde el botón `🌐` Vista previa web local → Marcadores):** Los marcadores (`local_preview_bookmarks_manage`) y las tarjetas Mini-App viven en el **botón `🌐` (Vista previa web local) arriba a la derecha → Marcadores**. Apps Node.js gestionadas por el Daemon en `127.0.0.1:18400–18999`, punto de salud en vivo, panel de gestión (Resumen, Logs, AI Schema, Inicio/Parada/Reinicio, Respaldo máx. 4 MB, Desinstalar), **despliegue en servidor siempre activo** (datos preservados + reversión automática, nodos controlados excluidos), CLI `imcodes apps` y MCP `mini_apps_manage`. **Listas para IA por defecto (sin pedirlo):** Toda Mini-App creada por IA expone automáticamente APIs HTTP/JSON en loopback local y `GET /api/schema` para la propia IA de IM.codes (control desde el chat), sin incrustar un chat de IA duplicado ni un cliente directo de API LLM en su UI. Las Mini-Apps instaladas se **indexan automáticamente para el LLM**: crea **Control de gastos IA** una vez y luego en cualquier chat di *«apunta 12 € de comida»* para que lea `/api/schema` y la actualice por HTTP local.
- **OPC 2.0 y Consejo Asesor:** **Oficina de Presidencia** de nivel superior, asistente de 30 s, 6 plantillas de sector, `org_units_manage`, **Consejo Asesor** (`advisory_council_manage`, `general_3` / `lightweight_1`, votación a ciegas) y puertas visuales de aceptación.
- **Centro de Memoria (4 pestañas) y conocimiento en 3 capas:** `memory_manage` para memoria importante en 3 niveles (presupuesto combinado 25,000 tokens / mínimo 4,000 tokens), compactación asíncrona 4 en 1, **historial de 15 versiones de identidad** y **montaje documental en 3 capas** (índice L0/L1 sin LLM + RAG híbrido L2).
- **Superasistente móvil personal y Live Control:** Android SMS/notificaciones incrementales + escudo OTP, Atajos iOS AppIntents, acciones inversas (**iOS < 26** fallback automático de alarmas) y voz/vídeo en tiempo real **Live Control** (barge-in, cámara/pantalla compartida, WebRTC P2P DataChannel, captura local en PC).

## Antes vs IM.codes

| Dimensión | Múltiples ventanas IA tradicionales | IM.codes |
|---|---|---|
| **Caos de ventanas** | 30+ pestañas y chats sueltos sin saber qué está bloqueado | Espacio agregado unificado + **Modo de Tareas Global** en vivo |
| **Alcance** | Solo wrapper de chat para programar | Un ciclo para **código, ops, Office Cloud Docs (DOCX/XLSX/PPTX), cron y escritorio** |
| **Sub-agentes y memoria** | Sub-agentes efímeros de caja negra con amnesia | Ventana principal crea/reutiliza **sub-ventanas con memoria compartida** + identidad de 4 niveles |
| **Cuotas y failover** | Una cuenta se agota mientras otra sigue libre | **Balanceo automático de 7 días** entre servidores y usuarios del SO |
| **Calidad y auditoría** | Una IA se autoevalúa y cuela errores | Ciclo **`Executor × Auditor`** P0 multi-proveedor (Antigravity/Claude + Codex) hasta verde |
| **Fuera del escritorio** | Atado al escritorio o peleando con VPNs | **Móvil primero**: (1) Chats y tareas → (2) Asignar y aprobar → (3) **4K Remoto (`AIDesk`)** + **Remote Computer Use (RCU)** + Apple Watch |

## Capturas de pantalla

### Escritorio

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="49%" /></a>
</p>

### iPad / Tablet

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad2.png"><img src="../landing/imcodes-ipad2.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad3.png"><img src="../landing/imcodes-ipad3.png" width="48%" /></a>
</p>

### iPhone Duo / Plegable

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="../landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="../landing/imcodes-duo2.png" width="48%" /></a>
</p>

### Móvil

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m0.png"><img src="../landing/imcodes-m0.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m1.png"><img src="../landing/imcodes-m1.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m2.png"><img src="../landing/imcodes-m2.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m3.png"><img src="../landing/imcodes-m3.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m4.png"><img src="../landing/imcodes-m4.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m5.png"><img src="../landing/imcodes-m5.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m6.png"><img src="../landing/imcodes-m6.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m7.png"><img src="../landing/imcodes-m7.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m8.png"><img src="../landing/imcodes-m8.png" width="32%" /></a>
</p>

### Apple Watch

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch1.png"><img src="../landing/imcodes-watch1.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch0.png"><img src="../landing/imcodes-watch0.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch2.png"><img src="../landing/imcodes-watch2.png" width="31%" /></a>
</p>

Desde la muñeca puedes supervisar sesiones, ver no leídos, recibir notificaciones y responder por voz.

## Descarga

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS, iPadOS y Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)
- **Web App:** [app.im.codes](https://app.im.codes)
- **Android (última · R2 CDN):** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (Sin Google)](https://im.codes/api/downloads/latest/android-without-fcm)
- **Instaladores de escritorio (última · R2 CDN):** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **Versiones anteriores:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## Instalación

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## Inicio rápido

> Puedes usar `app.im.codes` directamente o autoalojar IM.codes en tu propio servidor cuando quieras.

1. **Equipos de escritorio (macOS / Windows / Linux):** descarga e inicia sesión en la **Desktop App**; vincula tu máquina automáticamente sin comandos de terminal.
2. **Servidores Linux sin GUI:** instala la CLI y ejecuta:

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

Vincula tu máquina, arranca el daemon como servicio del sistema y la muestra en tu panel web/móvil. Consulta la [Guía de usuario](https://im.codes/guide/es.html).

## Autoalojamiento

### Configuración en un comando

Requiere Docker y un dominio apuntando al servidor:

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

Genera la configuración, inicia PostgreSQL + servidor + Caddy con HTTPS automático, crea la cuenta `admin` y vincula el daemon local. Para conectar más máquinas:

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### Configuración manual

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # genera .env con secretos aleatorios e imprime la clave admin
docker compose up -d
```

El `docker-compose.yml` generado usa `pgvector/pgvector:pg18` para PostgreSQL. Inicia sesión en `https://your-domain` con `admin` y vincula tus equipos con `imcodes bind`.

## Windows

Windows cuenta con soporte nativo sin necesidad de WSL. Conexión directa por protocolos nativos SDK y ACP en más de 18 motores de IA.

### Instalar y vincular (Windows)

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

### Actualizar (Windows)

```cmd
imcodes upgrade
```

También puedes actualizar de forma remota desde el panel web.

### Solución de problemas (Windows)

Si el daemon se detiene tras una actualización automática:

```cmd
imcodes repair-watchdog
```

Si `imcodes` no se reconoce en tu `PATH`:

```cmd
npm prefix -g
setx PATH "<npm-prefix-path>;%PATH%"
```

Abre una **nueva** ventana de terminal. Revisa `%USERPROFILE%\.imcodes\watchdog.log` para errores del watchdog.

## Arquitectura y referencia de automatización

```
Tú (navegador / escritorio / móvil / Apple Watch)
        ↓ WebSocket
Server (autoalojado + pgvector + Cloud Docs)
        ↓ WebSocket
Daemon (máquinas dev)  |  imcodes-edge (Nodos Controlados tras NAT / AIKVMbox opcional)
        ↓ protocolos nativos SDK / ACP / MCP gestionado
Agentes IA (Claude Code / Codex / Antigravity CLI / Qwen / Cursor / Copilot / OpenCode y más)
        ↔ imcodes send / collab_send (entre agentes y servidores)
```

- **Daemon y Edge:** El daemon Node.js se conecta directamente por **protocolos nativos SDK y ACP** a 18+ motores de IA (Claude Code SDK, Codex SDK, Antigravity CLI `agy-sdk`, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code y CodeBuddy) — listo para usar. Las máquinas tras NAT ejecutan `imcodes-edge`. Todo permanece en tu infraestructura.
- **Superficie MCP gestionada:** stdio MCP acotado en tiempo de ejecución a la sesión, proyecto, usuario y servidor (los agentes no pueden suplantar identidad). Cubre **Memory** (`search_memory`, `list_memory_summaries`, `get_memory_sources`, `save_observation`, `save_preference`), **Task Pairs y Pool** (`pair_create`, `pair_dispatch`, `pair_verdict`, `pair_close`, `pair_task_update`, `pair_resource_claim`, `execution_pool_get` / `execution_pool_set`), **Nodos y Computer Use** (`list_machines`, `exec_remote`, `send_file_to_machine`, `fetch_file_from_machine`, `computer_use_docs`, `computer_use_call`), **Cloud Docs** (`cloud_docs`), **mensajería** (`send_list_targets`, `send_im_message` / `collab_send`), **Cron** (`cron_create`, `cron_list`, `cron_update`, `cron_delete`, `cron_*_self`), **alias/pins** (`resolve_alias`, `save_alias`, pins, hotwords de voz), **Capabilities** (`capability_*`) y **P2P / reenvío de puertos** (`p2p_*`, `port_forward_*`, `local_preview_bookmarks_manage`, `mini_apps_manage`, `org_units_manage`, `advisory_council_manage`, `memory_manage`, `mobile_action_trigger`, `mobile_calendar_manage`, `mobile_alarm_manage`).
- **Automatización local con `imcodes send` y sesiones Script:** `imcodes send` envía mensajes a cualquier ventana de la **máquina local** (usa `collab_send` entre servidores), con disyuntores de profundidad, tasa y broadcast integrados para conectar logs, webhooks, scripts de ops, bots y alertas CI. Atajos: `@` archivos, `@@` Team (`@@all(config)` / `@@all+`), `;` alias, `^` Nodos Controlados y `&` Cloud Docs.

```bash
# Sesiones internas gestionadas (--reply requiere IMCODES_SESSION)
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"

# Sistemas externos (GitHub PR/Issue, alertas CI, bots) con webhook asíncrono
imcodes send "Claude" "CI failed on main — check /tmp/ci.log and fix" \
  --callback https://hooks.example.com/imcodes-result \
  --callback-meta '{"pr":42,"repo":"app"}' \
  --callback-doc @/etc/imcodes/ci-callback-api.md
```

> **Consejo:** `--reply` es solo para sesiones internas gestionadas. Para callbacks externos usa `--callback <url>`, `--callback-meta <json>` y `--callback-doc <texto o @archivo>`. Guarda contratos de API frecuentes en la identidad de sesión para aprovechar el caché de prompts.

```python
# monitor.py — vigila un log en una sesión script y avisa al agente
import subprocess, time

while True:
    with open("/var/log/app.log") as f:
        for line in f:
            if "ERROR" in line:
                subprocess.run([
                    "imcodes", "send", "Claude",
                    f"Fix this error and write the patch to /tmp/fix.patch:\n{line}"
                ])
    time.sleep(30)
```

### Internacionalización

7 idiomas: English, 简体中文, 繁體中文, Español, Русский, 日本語 y 한국어. Selector en el pie de la barra lateral.

### Qué NO es IM.codes

- No es otro IDE de IA
- No es solo un wrapper de chat
- No es solo un cliente de terminal remoto
- No reemplaza a Claude Code, Codex, Antigravity CLI ni Qwen
- Es la capa de mensajería, memoria, revisión y control a su alrededor

## Complemento de hardware opcional: AIKVM (~$15 AIKVMbox)

Cuando un equipo está apagado, bloqueado o necesita reinstalación desde BIOS, el **AIKVMbox** (~$15 en hardware DIY de referencia: OneCloud Amlogic S805 usado + capturadora MS2109 HDMI) funciona como **complemento opcional** gestionado por `imcodes-edge` para control IP-KVM BIOS→SO (**Powered by IM.codes**). Sitios: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · Repos: [im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk) · [im4codes/remote-computer-use](https://github.com/im4codes/remote-computer-use).

- **WebRTC P2P/TURN y captura hasta 60Hz:** Declara `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1` sin relé HTTP/WS y con fallback/recuperación MJPEG. La capturadora admite hasta **60Hz** (`1080p`/`720p`): P2P directo sin tope artificial de FPS y TURN adaptado con `relayBitrateCapBps`.
- **USB OTG HID, Virtual Media (MSD) y ATX:** Teclado/ratón USB OTG HID / CH9329, montaje ISO por subida o URL remota, control ATX por `/dev/gpiochipN` compatible con SQLite de One-KVM y **nomenclatura automática por serie en 7 niveles**.
- **Puente IA sin drivers y mapa de teclas multi-SO:** `crates/imcodes-aikvm-bridge/` usa serie CDC-ACM para árbol UI y `OP_TYPE_TEXT` (con fallback USB HID) y recuerda mapeo `macOS ↔ Windows/macOS/Linux` por equipo. En destinos Windows con puente serie USB, el pegado de un solo fragmento escribe en el portapapeles y envía `Ctrl+V` (multifragmento o peticiones sin el campo omiten portapapeles); en otros casos recurre a texto por serie o **entrada HID Unicode/chino**.
- **Operación:** Salta asistentes de contraseña inicial hacia root shell, barra de estado fija de 1 línea, compatibilidad con One-KVM v2, PiKVM `kvmd`, NanoKVM y JetKVM, además de `scripts/aikvm-lan-provision.mjs`.

### Vista rápida (`AIKVMbox`)

| Especificación | Destacado |
|---|---|
| **Resolución y FPS** | **`1080p · Up to 60 FPS`** — sin tope artificial en P2P WebRTC; relé adaptado por ancho de banda |
| **Streaming de vídeo** | **`Hardware H.264`** — baja latencia con fallback y recuperación automática MJPEG |
| **Hardware de referencia** | **`~$15 AIKVMbox`** — control BIOS, ISO virtual, energía ATX y USB HID |
| **Tamaño binario** | **`7.5 MB`** — binario estático único, cero dependencias del sistema |

*Nota: La capturadora admite hasta **60Hz** (`1080p`/`720p`); el FPS real varía según hardware (ARMv7 / ARM64 / x86).*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="Vista de control AIKVMbox 1920x1080 H.264 V4L2 M2M" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Interfaz de montaje ISO Virtual Media MSD" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="Diagrama de topología AIKVM" /></a>
</p>

### Lista de materiales BOM (~$15 total, precios de segunda mano)

| Componente | Especificación / Rol | Coste est. |
|---|---|---|
| OneCloud (玩客云) | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | ~$4–8 (¥20–50) |
| MS2109 HDMI→USB | Capturadora HDMI 1080p | ~$5–6 (¥30–40) |
| Cables y ATX (opc.) | USB-A OTG macho-macho, HDMI, Ethernet, GPIO ATX opc. | ~$3–5 |

### Referencias KVM open-source y cumplimiento de licencias

| Proyecto | Stars | Licencia | Rol |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | Referencia IP-KVM OneCloud (`docs.one-kvm.cn`) |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Ecosistema IP-KVM Raspberry Pi (`kvmd`, `pikvm.org`) |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | IP-KVM RISC-V SG2002 económico (`wiki.sipeed.com/nanokvm`) |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | IP-KVM Go + WebRTC H.264 (`jetkvm.com`) |

> **Cumplimiento de licencia:** IM.codes usa **BSL 1.1**. Los proyectos anteriores se citan únicamente como reconocimiento, comparación e interoperabilidad — **no se ha copiado código GPL/AGPL en IM.codes**.

## Requisitos

- macOS, Linux o Windows (sin WSL: `irm https://im.codes/install.ps1 | iex`, alternativa `npm install -g imcodes`)
- Node.js >= 22
- **Conexión directa por protocolos nativos SDK y ACP** en 18+ motores de IA — listo para usar.
- Al menos un agente de IA: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code o CodeBuddy

## Acerca de

Este es un proyecto personal, 100% autoimpulsado con el propio IM.codes. Empezó con [Claude Code](https://github.com/anthropics/claude-code) en sus inicios; hoy se desarrolla y entrega por completo con Antigravity y [Codex](https://github.com/openai/codex). Adiós, Claude — hasta nunca.

## Descargo de responsabilidad

IM.codes es un proyecto independiente de código disponible (source-available) y no está afiliado, respaldado ni patrocinado por Anthropic, OpenAI, Google, Alibaba ni ninguna otra empresa mencionada. Todas las marcas pertenecen a sus respectivos propietarios.

## Licencia

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [Guía de licencia comercial](../COMMERCIAL-LICENSE.md) | [Avisos de terceros](../THIRD_PARTY_NOTICES.md)

- **Uso no productivo y producción personal:** El uso no productivo (evaluación, pruebas, desarrollo), copia, modificación y redistribución que conserve avisos y términos de marca es gratuito para cualquier tamaño de organización. El uso productivo personal por personas físicas en dispositivos/servidores propios (no desplegado centralmente ni compartido en organización, excluyendo hosting/SaaS/marca blanca para terceros) es permanentemente gratuito sin importar el tamaño del empleador.
- **Uso productivo interno en equipos pequeños:** Cubierto gratis por la Additional Use Grant solo si **simultáneamente** hay **<= 5** usuarios/asientos activos **y** **<= 50** personas en la organización, sumando entidad legal, filiales y todas las instancias.
- **Fuera de la concesión adicional (licencia comercial):** Antes de la fecha de cambio, superar cualquiera de los dos umbrales (`6/50` o `5/51`) o usar en producción para hosting/SaaS multi-tenant/reventa de marca blanca (incluso 1 persona) requiere licencia comercial vía `support@im.codes`.
- **Fecha de cambio:** Se convierte a [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) 4 años después de la publicación de cada versión (`2030-11-26` para esta versión).
- **Versiones anteriores:** Las versiones de IM.codes publicadas antes de adoptar Business Source License 1.1 siguen bajo licencia MIT para esos commits anteriores.

© 2026 [IM.codes](https://im.codes)
