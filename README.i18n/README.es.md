# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

**Workbench de AI Force autoalojado, de código disponible y sin vendor lock-in: Task Pairs y Execution Pool multi-proveedor, Nodos Controlados y Computer Use detrás de NAT, Escritorio Remoto 4K integrado, Cloud Docs + ONLYOFFICE y colaboración en equipo en tiempo real.**

> Deja de chatear con una sola IA. Dirige una AI Force.<br>
> Un solo workbench: cada modelo y cada máquina bajo tu mando.<br>
> — IM.codes

IM.codes unifica tus agentes de IA, máquinas remotas y documentación del equipo en un solo workbench en tiempo real. **Autoalojado, de código disponible ([BSL 1.1](#licencia)) y sin vendor lock-in** — tu memoria, código, documentos y herramientas permanecen en tu propia infraestructura y puedes combinar o cambiar de modelo y proveedor libremente ([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [OpenClaw](https://openclaw.com), [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy y más).

> **Nota:** Este archivo es una traducción. **El README en inglés (`../README.md`) es la versión canónica.** Si hay alguna diferencia, prevalece la versión en inglés.

## Pilares principales

| Pilar | Qué ofrece |
|---|---|
| **Task Pairs y Execution Pool (`Pair`)** | Un Brain insignia descompone objetivos en Briefs con dependencias y checklists numerados, despacha pares aislados `Executor × Auditor` en Split View nativo, cubre puntos ciegos de un solo modelo , distribuye el uso entre proveedores y cambia según tu Execution Pool ante límites de cuota con convergencia `PASS` / `REWORK`. |
| **Nodos Controlados y AI Computer Use (`OCU`)** | Convierte máquinas Linux, Windows y macOS detrás de NAT en nodos operados por IA sin IP pública, VPN ni puertos abiertos. Ejecución `exec_remote` acotada, transferencia directa/relé y automatización GUI/CDP mediante `computer_use_call` (`^^(nodeId)`). |
| **Escritorio Remoto 4K integrado (`AIDesk`) × `AIKVM`** | Integrado en IM.codes sin cuotas adicionales bajo tu licencia. Supervisa hasta **16** equipos en el Muro Desktop (captura con 4 mosaicos) y combínalo con **AIKVM (~$15 AIKVMbox)** para control completo BIOS→SO. |
| **AIKVM (IP-KVM AIKVMbox ~$15)** | IP-KVM a nivel BIOS para IA y humanos gestionado por `imcodes-edge` en **AIKVMbox** (~$15; hardware de referencia: OneCloud + MS2109): `V4L2 M2M` H.264 con fallback MJPEG, Virtual Media (MSD), ATX GPIO, puente CDC-ACM `imcodes-aikvm-bridge` y compatibilidad multi-backend. Sitios: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · Repos: [aikvm](https://github.com/im4codes/aikvm) · [aidesk](https://github.com/im4codes/aidesk). |
| **Cloud Docs y edición colaborativa (`ONLYOFFICE`)** | Cloud Docs + ONLYOFFICE + DocBuilder integrados. Guarda especificaciones, runbooks y AI Skills, inyecta cualquier documento con `&` en el chat y crea, convierte y edita DOCX/XLSX/PPTX/Markdown en equipo. |
| **Colaboración en tiempo real y control de acceso** | Colabora en tiempo real en ordenadores de desarrollo del equipo, Nodos Controlados, sesiones/sub-sesiones y Cloud Docs por usuario o grupo (`viewer` o `participant`) con revocación en un clic; grupos privados aíslan tus equipos personales y familiares. |
| **Sincronización de 3 pantallas e iPhone Duo** | Continuidad fluida entre escritorio, tablet, **iPhone Duo / Plegable**, móvil y Apple Watch con pestañas y paneles sincronizados. |

## Capturas

### Escritorio

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="24%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="24%" /></a>
</p>

### iPad / Tableta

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
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m0.png"><img src="../landing/imcodes-m0.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m1.png"><img src="../landing/imcodes-m1.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m2.png"><img src="../landing/imcodes-m2.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m3.png"><img src="../landing/imcodes-m3.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m4.png"><img src="../landing/imcodes-m4.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m5.png"><img src="../landing/imcodes-m5.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m6.png"><img src="../landing/imcodes-m6.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m7.png"><img src="../landing/imcodes-m7.png" width="18%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m8.png"><img src="../landing/imcodes-m8.png" width="18%" /></a>
</p>

### Apple Watch

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch1.png"><img src="../landing/imcodes-watch1.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch0.png"><img src="../landing/imcodes-watch0.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch2.png"><img src="../landing/imcodes-watch2.png" width="31%" /></a>
</p>

La compatibilidad con Apple Watch cubre monitorización rápida de sesiones, contadores de no leídos, notificaciones push y respuestas rápidas desde la muñeca.

## Task Pairs y Execution Pool multi-proveedor

Coordina múltiples modelos de IA como un equipo de ingeniería disciplinado en lugar de depender de un solo modelo en una ventana de chat.

- **Descomposición por Brain y dependencias.** Un Brain insignia divide objetivos en Briefs con dependencias y checklists numerados (`pair_create`, `pair_task_update`) en worktrees o directorios aislados.
- **Execution Pool multi-proveedor.** Combina modelos de Claude Code, Codex, Antigravity CLI, Qwen y más para cubrir puntos ciegos, distribuir el uso entre proveedores y cambiar según la configuración del Execution Pool ante límites de cuota.
- **Split View nativo (`Executor × Auditor`).** Supervisa implementación y auditoría en paralelo con actualización de checklist y convergencia estructurada `PASS` / `REWORK`.
- **Global Task Mode sin ataduras.** Orquesta flujos multifase entre servidores y cambia de modelo o proveedor en cualquier momento.

## Nodos Controlados y Escritorio Remoto 4K integrado (`AIDesk` × `AIKVM`)

Convierte equipos Linux, Windows y macOS detrás de NAT en nodos operados por IA y escritorios remotos accesibles para humanos sin IP pública, VPN ni redirección de puertos. Combina **AIDesk** (4K a nivel SO) con **AIKVM** (`~$15 AIKVMbox`, justo debajo) para cubrir desde recuperación BIOS hasta el escritorio.

- **Una AI Force, múltiples máquinas.** Escribe `^` (o `^^(nodeId)`) para ejecutar `exec_remote`, transferir archivos o automatizar GUI y navegador CDP con `computer_use_call` y [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use) (Leo, MIT).
- **Escritorio Remoto 4K integrado.** Abre escritorios Windows, macOS y Linux en navegador o móvil con navegación táctil y ratón virtual.
- **Muro Desktop multiequipo (hasta 16 hosts).** Supervisa y alterna hasta 16 máquinas simultáneamente en una pantalla (la captura muestra una vista de 4 mosaicos), manteniendo siempre el control humano final.
- **Credenciales independientes y acceso revocable.** Desactiva o revoca el acceso de cualquier nodo en un clic.

## AIKVM — IP-KVM a nivel BIOS (AIKVMbox ~$15)

Convierte un **AIKVMbox** de ~$15 (hardware de referencia: Amlogic S805 usado + capturadora HDMI MS2109) en un nodo IP-KVM a nivel BIOS gestionado por `imcodes-edge` (**Powered by IM.codes**). Sitios oficiales: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · Repositorios: [im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk).

- **WebRTC P2P/TURN y captura hasta 60Hz:** Declara `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1` sin relay HTTP/WS de video o entrada, reutilizando menús de calidad, FPS y `relayBitrateCapBps` (con fallback automático a MJPEG). La capturadora soporta hasta **60Hz** nativos (`1080p`/`720p`): sin límite artificial en P2P directo; TURN se controla por ancho de banda.
- **USB OTG HID, Virtual Media (MSD) y ATX:** Teclado/ratón USB OTG HID / CH9329, carga o montaje de ISOs desde URL remota, control ATX nativo vía `/dev/gpiochipN` compatible con SQLite de One-KVM y **autonumeración de 7 niveles por serie de hardware** para distinguir múltiples `AIKVMbox`.
- **Puente IA sin drivers y mapas de teclado:** `crates/imcodes-aikvm-bridge/` usa serial CDC-ACM en Windows para árbol UI y `OP_TYPE_TEXT` sin IME (fallback automático a USB HID), más autodetección/memoria por equipo para `macOS ↔ Windows/macOS/Linux`.
- **Operación y consola:** Terminal directo a root shell omitiendo asistentes de contraseña inicial (detección Armbian de solo lectura), barra fija de una línea, One-KVM v2 / PiKVM (`kvmd`) / NanoKVM / JetKVM y `scripts/aikvm-lan-provision.mjs`.

### Resumen (`AIKVMbox`)

| Especificación | Destacado |
|---|---|
| **Resolución y FPS** | **`1080p · Hasta 60 FPS`** — sin límite artificial de FPS en WebRTC P2P directo; relay adaptado al ancho de banda |
| **Streaming de video** | **`H.264 por hardware`** — baja latencia y fluidez, con respaldo y recuperación automática a MJPEG |
| **Hardware de referencia** | **`~$15 AIKVMbox`** — control a nivel BIOS, ISO virtual, energía ATX y USB HID |
| **Tamaño del binario** | **`7.5 MB`** — un único archivo estático, cero dependencias, conectar y listo |

*Nota: La capturadora admite nativamente hasta **60Hz** (`1080p`/`720p`); la tasa de fotogramas real varía según el hardware (ARMv7 / ARM64 / x86).*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="Vista de control AIKVMbox 1920x1080 H.264 V4L2 M2M" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Interfaz Virtual Media MSD" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="Diagrama de topología AIKVM" /></a>
</p>

### Lista de hardware de referencia (~$15, precios de segunda mano)

| Componente | Especificación / Rol | Costo est. |
|---|---|---|
| OneCloud | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | ~$4–8 |
| MS2109 HDMI→USB | Capturadora HDMI 1080p | ~$5–6 |
| Cables y ATX (opc.) | USB OTG macho-macho, HDMI, Ethernet, ATX GPIO opcional | ~$3–5 |

### Referencias KVM open source y aviso de licencias

| Proyecto | Stars | Licencia | Rol |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | Referencia IP-KVM en OneCloud (`docs.one-kvm.cn`) |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Ecosistema IP-KVM Raspberry Pi (`kvmd`, `pikvm.org`) |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | IP-KVM RISC-V SG2002 económico (`wiki.sipeed.com/nanokvm`) |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | IP-KVM Go + WebRTC H.264 (`jetkvm.com`) |

> **Cumplimiento de licencias:** IM.codes usa licencia **BSL 1.1**. Los proyectos anteriores se mencionan solo por reconocimiento, comparación e interoperabilidad de protocolos: **cero código GPL/AGPL copiado**.

## Cloud Docs y edición colaborativa

Cloud Docs integrado con ONLYOFFICE y DocBuilder para mantener especificaciones, runbooks y AI Skills junto al código.

- **Inyección instantánea con `&`.** Escribe `&` en el composer o usa la herramienta MCP `cloud_docs` para listar, leer, editar, convertir y compartir documentos DOCX/XLSX/PPTX/Markdown.

## Colaboración en equipo en tiempo real (equipos, servidores y escritorios)

Trabaja en equipo en tiempo real sobre ordenadores de desarrollo dedicados, Nodos Controlados, sesiones vivas, sub-sesiones y Cloud Docs — igual que un escritorio remoto y pair programming sobre el mismo proyecto — con roles `viewer` (observación de solo lectura) o `participant` (pair programming, envío de prompts y operación en nodos autorizados), revocación en un clic y grupos privados para máquinas personales.

## Descarga

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS, iPadOS y Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424) (lista de sesiones, contadores de no leídos y respuestas rápidas desde la muñeca)
- **App web:** [app.im.codes](https://app.im.codes)
- **Android (última versión · R2 CDN):** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (Sin Google)](https://im.codes/api/downloads/latest/android-without-fcm)
- **Instaladores de escritorio (última versión · R2 CDN):** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **Versiones anteriores:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## Por qué

Cuando te alejas del escritorio, la mayoría de los flujos con coding agents se rompen. El agente sigue ejecutándose en un terminal, pero continuar normalmente implica SSH, `tmux attach`, escritorios remotos o esperar hasta volver al portátil.

Ese problema de acceso es solo la mitad. El trabajo complejo con coding agents también necesita un criterio más estable: un solo modelo puede caer en patrones familiares, pasar por alto problemas o producir respuestas inestables en tareas difíciles. Cambiar de provider puede aportar otra perspectiva, pero sin contexto compartido también puede perder el hilo.

[IM.codes](https://im.codes) está pensado para ambas necesidades. Mantiene esas sesiones al alcance desde móvil o web: abrir el terminal, inspeccionar archivos y cambios Git, previsualizar localhost desde otro dispositivo, recibir notificaciones cuando el trabajo termina, invitar a otra persona a la misma sesión o servidor y mantener varios agentes en marcha sobre tu propia infraestructura. También combina "Shared Agent Context y memoria" con "Auditoría cross-modelo y discusiones Team": la recuperación duradera viene de resúmenes del trabajo completado, mientras que la discusión Team es revisión cross-modelo estructurada antes de que el código aterrice. No vuelve perfecto el resultado, pero reduce puntos ciegos de un solo modelo y ayuda a que el trabajo complejo converja con más revisión.

No es otro IDE de IA ni un cliente genérico de terminal remota. Es la capa de mensajería, memoria y revisión alrededor de coding agents basados en terminal.

## OpenSpec Auto Deliver

Para cambios basados en OpenSpec, Auto Deliver convierte un change folder en una ejecución de entrega supervisada de extremo a extremo: revisión proposal/spec, implementación, validación, auditoría Team, scoring automático por módulo, gates de retrabajo y handoff final visible.

- **Pipeline de cambio con un clic.** Se lanza desde una sesión de coding transport-backed. IM.codes resuelve la sesión propietaria, bloquea el carril Team para evitar ejecuciones en conflicto, lee `tasks.md` y mantiene una proyección viva en la UI.
- **Auditoría spec antes de implementar.** El audit-repair opcional de propuesta/spec usa el flujo Team normal (por defecto `audit>review>plan`) y lee un JSON autoritativo en vez de confiar en resúmenes de chat.
- **Bucle de implementación guiado por tareas.** El daemon envía prompts de implementación enfocados a la misma sesión, trabaja solo en ese cambio OpenSpec, sigue tareas checked/unchecked y muestra candidatos seguros de comandos de validación descubiertos en manifests del proyecto.
- **Scoring automático por módulo.** Cada auditoría produce puntuaciones estructuradas para `spec`, `tasks`, `implementation`, `tests` y `risk`, con evidencia y resumen visibles en los detalles de ejecución.
- **Auditoría de implementación y gates de retrabajo.** El veredicto final con puntuación — `PASS`, `REWORK` o `BLOCKED` — decide si la ejecución pasa, repara mientras haya límites o requiere decisión humana.
- **Fail-closed y control humano.** Auto Deliver pide intervención humana ante salida de auditoría inválida, límites agotados, interferencia manual, estado Team incompatible o tareas ilegibles. No hace stage, commit ni push de código.

## Programación colaborativa

Colabora en tiempo real en una pestaña, sub-sesión o equipo de desarrollo del equipo con otro compañero. Usa `viewer` para review de solo lectura o `participant` cuando un teammate deba hacer pair programming y enviar prompts a las sesiones cubiertas. Los mensajes colaborativos llevan actor label y el acceso puede degradarse o revocarse desde la UI.

## Shared Agent Context y memoria

IM.codes convierte continuamente el trabajo ya resuelto de los agentes en memoria reutilizable y vuelve a inyectar ese contexto en sesiones futuras.

- **Se guarda problema → solución, no ruido de logs.** Solo se materializan las salidas finales `assistant.text`; se excluyen deltas en streaming, tool calls, tool results y ruido intermedio.
- **Memoria personal con sincronización opcional en la nube.** La memoria cruda y la procesada permanecen siempre en local; los resúmenes procesados pueden sincronizarse opcionalmente con un pool en la nube a nivel de usuario compartido entre tus dispositivos.
- **Enterprise Shared Context consultable.** Los equipos pueden publicar memoria reutilizable en ámbitos workspace/project, inspeccionarla desde la UI, consultarla y ver estadísticas, en lugar de esconder contexto dentro de prompts invisibles. Esta parte sigue en desarrollo activo y todavía no ha pasado pruebas completas de producción.
- **Recuperación multilingüe.** La búsqueda semántica local y el recall del servidor con pgvector usan embeddings multilingües para encontrar soluciones relacionadas entre inglés, chino, japonés, coreano, español, ruso y repos mixtos.
- **Inyección automática donde importa.** El historial relevante se inyecta tanto por mensaje como al iniciar la sesión, con tarjetas en la timeline que muestran qué se recuperó, por qué, la puntuación de relevancia, el número de recalls y el último uso.
- **Visible y controlable por el usuario.** La UI de Shared Context separa raw events, processed summaries, cloud memory y enterprise memory, con controles de consulta, vista previa, archive/restore y configuración de procesamiento.

## Herramientas MCP gestionadas

IM.codes expone un servidor stdio MCP gestionado por el daemon a los providers basados en SDK compatibles. Los agentes reciben una única superficie de herramientas con alcance de runtime para memoria, orquestación de Task Pairs y Execution Pool, Nodos Controlados y Computer Use (OCU), Cloud Docs, mensajería agent-to-agent, Cron, capacidades, alias privados, mensajes fijados, hotwords de voz y reenvío P2P — sin tokens de autenticación crudos ni comandos shell improvisados.

- **Memoria y procedencia.** `search_memory` y `list_memory_summaries` buscan o consultan el namespace de memoria vinculado al llamador; `get_memory_sources` expande hits en fragmentos fuente; `save_observation` y `save_preference` guardan hechos, decisiones y preferencias del usuario.
- **Task Pairs y Execution Pool.** `pair_create`, `pair_dispatch`, `pair_verdict`, `pair_close`, `pair_task_update` y `execution_pool_get` / `execution_pool_set` coordinan flujos aislados `Executor × Auditor` entre proveedores.
- **Nodos Controlados y AI Computer Use.** `list_machines`, `exec_remote`, `send_file_to_machine`, `fetch_file_from_machine`, `computer_use_docs` y `computer_use_call` operan equipos detrás de NAT y automatización GUI/CDP con seguridad.
- **Cloud Docs y herramientas colaborativas.** `cloud_docs` permite listar, leer, crear, convertir, editar y compartir documentos ONLYOFFICE / DocBuilder, junto con alias privados (`resolve_alias`, `save_alias`), gestión de capacidades (`capability_*`), mensajes fijados, hotwords de voz y P2P / port forwarding (`p2p_*`, `port_forward_*`).
- **Mensajería de agentes y programación Cron.** `send_list_targets` y `send_im_message` (`send_message`) coordinan sesiones hermanas mediante el pipeline protegido de `imcodes send`, mientras que `cron_create`, `cron_list`, `cron_update` y `cron_delete` (y `cron_*_self`) gestionan tareas programadas con expiración y zona horaria.
- **Identidad de runtime y visibilidad.** Las llamadas se vinculan en runtime a la session, project, user y server actuales sin posibilidad de falsificación. La UI de Shared Context muestra disponibilidad MCP por provider, estado de tool-family gates, razones de degradación y llamadas recientes redactadas.

## Ejecución Supervisada y Auto Audit

IM.codes puede conducir sesiones de agent compatibles turno a turno — un supervisor con tus propias instrucciones evalúa cada turno completado en el límite idle y decide auto-continuar, devolver el control o disparar un bucle de auditoría, en lugar de que tengas que escribir "continue" cada ronda.

- **Modos Auto por sesión.** Configura `off`, `supervised` o `supervised_audit` por sesión, en vez de forzar una sola política en todo el sistema.
- **Comprobaciones de finalización en el límite idle.** Cuando un turno termina, IM.codes puede clasificarlo como `complete`, `continue` o `ask_human` y enviar el siguiente continue prompt dentro de la misma sesión.
- **Automatización fail-closed.** Auto supervision permanece visible en la timeline y en el footer, usa decisiones estructuradas y te devuelve el control si hay timeout, salida inválida o mala configuración.
- **Bucle opcional audit → rework.** En `supervised_audit`, un turno completado puede entrar automáticamente en un pipeline de auditoría y reenviar un brief de retrabajo a la misma sesión antes de devolverte el control.
- **Valores globales + overrides por sesión.** Define una vez el backend/modelo/timeout por defecto del supervisor y, cuando haga falta, sobrescribe backend/modelo/timeout, modo de auditoría e instrucciones personalizadas en cada sesión.
- **Pensado para flujos reales de IM.codes.** Auto supervision entiende flujos de OpenSpec, revisiones Team y coordinación entre agentes con `imcodes send` como pasos válidos del agente, no como una razón inmediata para parar y pedir a un humano.

## Funciones

### Alias privados

Guarda fragmentos de texto reutilizables vinculados al propietario y búscalos escribiendo `;` en el composer, o inserta directamente un marcador `;;(name)`. El mensaje mantiene visible el marcador mientras IM.codes resuelve y entrega el valor fuera de banda. Los agentes también pueden crear, buscar, editar y resolver alias mediante herramientas MCP gestionadas; los listados masivos solo exponen metadatos, evitando que una sola llamada vuelque todos los valores al contexto del modelo.

### Nodos controlados

Registra uno o varios ordenadores, escribe `^` para elegir un destino (o inserta `^^(name)`) y permite que los agentes autorizados trabajen en la máquina seleccionada. Pueden ejecutar comandos con alcance, transferir archivos individuales y usar herramientas Computer Use tipadas, lo que permite operar y coordinar una flota desde la misma conversación. La ejecución sigue bajo control del propietario y puede revocarse; cada nodo usa credenciales independientes y queda fuera de las listas normales de server/session. Los enlaces de descarga caducan, pero el instalador descargado puede conservarse y reutilizarse.

### Escritorio Remoto 4K integrado

Los nodos controlados y servidores compatibles con **Windows, macOS y Linux** ofrecen escritorio remoto 4K en vivo en navegador y móvil a Owners y Participants autorizados — incluido un Muro Desktop multiequipo para supervisar y alternar hasta 16 equipos simultáneamente (la captura muestra una vista de 4 mosaicos). Permite alternar entre control y solo vista, cambiar pantalla y resolución/calidad, y colaborar con varios espectadores o controladores autorizados; en móvil, la navegación táctil y el ratón virtual permiten manejar el escritorio desde un teléfono o una tableta.

El escritorio remoto selecciona automáticamente la mejor conexión disponible y usa fallback cuando no hay ruta directa. El acceso puede revocarse en cualquier momento y el propietario humano conserva siempre el control final.

### Computer Use y automatización del navegador

Los agentes SDK compatibles pueden controlar aplicaciones de escritorio mediante herramientas Computer Use tipadas. La ruta multiplataforma para aplicaciones de escritorio integra [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use), de Leo ([iFurySt](https://github.com/iFurySt)), publicado con licencia MIT; se acredita expresamente a ese proyecto por esta capacidad integrada.

La automatización del navegador es una función independiente implementada por IM.codes directamente sobre Chrome DevTools Protocol (CDP). Permite abrir, inspeccionar, navegar, hacer clic, rellenar y evaluar páginas; devuelve texto estructurado por defecto y una captura opcional solo cuando se solicita. El navegador gestionado también expone un endpoint CDP limitado al loopback para que scripts locales de Python o Node reutilicen la misma instancia activa.

### Terminal remota
Acceso completo al terminal de tus sesiones de agente desde cualquier navegador, sin SSH, VPN ni port forwarding. Puedes alternar entre modo terminal bruto y una vista de chat estructurada con tool calls, bloques de thinking y salida en streaming.

### Navegador de archivos y cambios Git
Explora archivos del proyecto en árbol, sube y descarga archivos, revisa estado Git con conteo de líneas añadidas y eliminadas, y abre vistas previas flotantes con resaltado de sintaxis, diff y vista previa HTML segura. Los enlaces locales en el chat también pueden mostrar imágenes en línea y ampliarlas en un lightbox flotante.

### Vista previa web local
Previsualiza tu servidor de desarrollo local desde cualquier dispositivo sin desplegar nada. El daemon hace proxy del tráfico `localhost` a través de un túnel WebSocket seguro.

### Móvil, reloj y notificaciones
Soporte completo para móvil, autenticación biométrica, notificaciones push, entrada interactiva para sesiones shell y respuestas rápidas desde Apple Watch.

### OpenSpec Auto Deliver
Ejecuta un cambio guiado por spec mediante un pipeline estructurado: auditoría proposal/spec, prompts de implementación, sugerencias de validación basadas en manifests, auditoría/retrabajo Team, scoring automático de spec/tasks/implementation/tests/risk y handoff fail-closed visible.

### Programación colaborativa
Colabora en una sesión viva para pair programming, o invita a compañeros a un workspace de servidor de desarrollo con alcance mediante roles viewer/participant.

### Auditoría cross-modelo y discusiones Team
La salida de un solo modelo no debería confiarse ciegamente. Las discusiones Team permiten que múltiples agentes — de distintos proveedores y estilos de pensamiento — colaboren en el análisis del mismo código antes de escribir una sola línea. Cada ronda sigue un pipeline multifase personalizable, donde cada agente lee todas las contribuciones anteriores. Diferentes modelos detectan diferentes tipos de problemas. Esta revisión cruzada entre proveedores encuentra problemas que un solo modelo suele pasar por alto antes de la implementación, reduciendo el retrabajo.

Modos integrados: `audit` (pipeline estructurado audit → review → plan), `review`, `discuss` y `brainstorm` — o define tu propia secuencia de fases. Funciona con Claude Code, Codex, Antigravity CLI y Qwen.

### Agentes transport con streaming
Soporte nativo de streaming para más de 15 integraciones CLI y SDK/transport — incluidos [Claude Code SDK](https://github.com/anthropics/claude-agent-sdk-typescript), [Codex SDK](https://github.com/openai/codex/tree/main/sdk/typescript), Antigravity CLI (`agy-sdk`), [OpenClaw](https://openclaw.com), [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes ACP, Pi, Muse Code y CodeBuddy — mediante protocolos de red, ACP o SDKs locales, sin scraping de terminal.

### Superficie MCP gestionada
Los providers SDK y ACP compatibles reciben automáticamente la superficie MCP gestionada por IM.codes con alcance de runtime: Memoria (búsqueda, resúmenes, fuentes, observaciones y preferencias), Task Pairs y Execution Pool, Nodos Controlados y AI Computer Use (OCU), Cloud Docs (`cloud_docs`), mensajería (`send_im_message` / `send_list_targets`), Cron (`cron_*`), capacidades, alias privados, mensajes fijados, hotwords de voz y P2P port forwarding. La UI informa estados ready/degraded por provider para saber qué familias de herramientas tiene disponibles cada modelo.

### Comunicación agente a agente
Los agentes pueden enviarse mensajes directamente mediante `imcodes send`.

El mismo flujo está disponible para agentes SDK mediante MCP: `send_list_targets` descubre targets hermanos válidos y `send_message` envía texto con alcance, referencias de archivos, solicitudes de respuesta o broadcasts sin exponer credenciales de routing crudas.

```bash
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"
```

También puedes usar sesiones `script` para automatizar flujos personalizados.

```python
# monitor.py — watch a log file, trigger agent when errors appear
import subprocess, time

while True:
    with open("/var/log/app.log") as f:
        for line in f:
            if "ERROR" in line:
                subprocess.run([
                    "imcodes", "send", "Claude",
                    f"Fix this error and write the patch to /tmp/fix.patch:
{line}"
                ])
    time.sleep(30)
```

```bash
# Webhook → agent: GitHub webhook handler triggers code review
curl -X POST https://your-server/webhook -d '{"pr": 42}' \
  && imcodes send "Gemini" "review PR #42, write summary to /tmp/review.md"

# CI → agent: post-build trigger
imcodes send "Claude" "tests failed on main, check CI log at /tmp/ci.log and fix" --reply
```

### Selector `@` inteligente
`@` busca archivos del proyecto; `@@` selecciona agentes para despacho Team.

### Gestión de múltiples servidores y sesiones
Conecta varias máquinas de desarrollo a un único panel.

### Barra lateral estilo Discord
Barra de iconos de servidor, árbol jerárquico de sesiones, contadores de no leídos y paneles fijados.

### Paneles fijables
Cualquier ventana flotante se puede fijar a la barra lateral.

### Panel del repositorio
Consulta issues, PRs, ramas, commits y ejecuciones CI/CD desde la app.

### Tareas programadas (Cron)
Automatiza flujos de agentes recurrentes con programación estilo cron.

Los agentes SDK pueden gestionar el mismo scheduler mediante MCP con `cron_create`, `cron_list`, `cron_update` y `cron_delete`, creando envíos estructurados para recordatorios, comprobaciones recurrentes, reviews delegadas o follow-ups mientras permanecen ligados a la identidad actual de proyecto/session.

### Sincronización entre dispositivos
Orden de pestañas y paneles fijados se sincronizan a través de la API de preferencias del servidor.

### Internacionalización
La interfaz soporta 7 idiomas.

### Actualizaciones OTA
El daemon puede actualizarse vía npm y dispararse desde la web.

## Lo que IM.codes no es

- No es otro IDE de IA
- No es solo un wrapper de chat
- No es solo un cliente de terminal remota
- No reemplaza Claude Code, Codex, Antigravity CLI, OpenClaw o Qwen
- Es la capa de mensajería y control alrededor de ellos

## Arquitectura

```
You (browser / mobile)
        ↓ WebSocket
Server (self-hosted)
        ↓ WebSocket
Daemon (your machine)
        ↓ tmux / transport / managed MCP
AI Agents (Claude Code / Codex / Antigravity CLI / OpenClaw / Qwen / Cursor / Copilot / OpenCode y más)
        ↔ imcodes send (agent-to-agent)
```

El daemon se ejecuta en tus máquinas y Nodos Controlados detrás de NAT, gestionando sesiones process-backed mediante tmux/ConPTY y sesiones transport-backed mediante SDKs, ACP o protocolos de red (Claude Code SDK, Codex SDK, Antigravity CLI, OpenClaw gateway, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code y CodeBuddy). También posee el servidor MCP gestionado que expone herramientas con alcance de runtime (Memoria, Task Pairs, Nodos Controlados/OCU, Cloud Docs, Send, Cron, capacidades, alias, pins, voz y P2P) a los providers compatibles. El servidor autoalojado retransmite sesiones, Cloud Docs y flujos de Escritorio Remoto 4K entre tus dispositivos y el daemon. Todo permanece en tu propia infraestructura.

## Instalación

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## Inicio rápido

> **Se recomienda encarecidamente autoalojar.** La instancia compartida `app.im.codes` es solo para pruebas.

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

Este comando vincula tu máquina, inicia el daemon, lo registra como servicio del sistema y hace que la máquina aparezca en el panel web/móvil.

### Conexión OpenClaw

Si OpenClaw está ejecutándose localmente, conecta IM.codes al gateway de OpenClaw en la máquina donde corre el daemon:

```bash
imcodes connect openclaw
```

Esto:

- se conecta por defecto a `ws://127.0.0.1:18789`
- reutiliza automáticamente el token desde `~/.openclaw/openclaw.json`
- sincroniza sesiones principales e hijas de OpenClaw en IM.codes
- guarda la configuración en `~/.imcodes/openclaw.json`
- reinicia el daemon para permitir la reconexión automática

```bash
imcodes connect openclaw --url ws://127.0.0.1:18789
OPENCLAW_GATEWAY_TOKEN=... imcodes connect openclaw
imcodes connect openclaw --url wss://gateway.example.com
```

Notas:

- las URLs remotas `ws://` sin TLS requieren `--insecure`
- usa `imcodes disconnect openclaw` para eliminar la configuración guardada
- este flujo solo se ha probado en macOS

## Autoalojado

### Configuración en un solo comando

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

### Configuración manual

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # generates .env with random secrets, prints admin password
docker compose up -d
```

El `docker-compose.yml` generado ya usa `pgvector/pgvector:pg18` para PostgreSQL.

## Windows (experimental)

Windows está soportado de forma nativa mediante ConPTY.

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

```cmd
imcodes upgrade
```

```cmd
imcodes repair-watchdog
```

```cmd
npm prefix -g
```

```cmd
setx PATH "<npm-prefix-path>;%PATH%"
```

```
%USERPROFILE%\.imcodes\watchdog.log
```

## Requisitos

- macOS o Linux
- Windows (experimental) vía ConPTY
- Node.js >= 22
- tmux en Linux/macOS
- Al menos un coding agent: Claude Code (CLI o SDK), Codex (CLI o SDK), Antigravity CLI, OpenClaw, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code o CodeBuddy

## Acerca de

Este es un proyecto personal. Yo prácticamente no escribí código: fue construido casi por completo por [Claude Code](https://github.com/anthropics/claude-code), con contribuciones importantes de [Codex](https://github.com/openai/codex) y Antigravity CLI.

## Descargo de responsabilidad

IM.codes es un proyecto independiente de código disponible (source-available) y no está afiliado, respaldado ni patrocinado por Anthropic, OpenAI, Google, Alibaba, OpenClaw ni ninguna otra empresa mencionada.

## Licencia

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [Guía de licencia comercial](../COMMERCIAL-LICENSE.md) | [Avisos de terceros](../THIRD_PARTY_NOTICES.md)

- **Uso no productivo y uso personal en producción:** El uso no productivo (evaluación, pruebas, desarrollo), la copia, modificación y redistribución conforme manteniendo avisos de derechos y marcas son gratuitos para cualquier tamaño de organización bajo BSL 1.1; el uso personal por personas físicas para desarrollo personal, aprendizaje, investigación o autoalojamiento personal en sus propios dispositivos o servidores (no desplegado centralmente ni compartido en una organización, ni para servicios comerciales alojados/SaaS/marca blanca a terceros) es gratuito permanentemente, sin importar el tamaño del empleador.
- **Equipos pequeños en producción interna:** Cubierto gratis bajo la Concesión de Uso Adicional solo si se cumplen **ambas** condiciones **agregadas entre entidad legal, filiales y todas las instancias**: **<= 5** usuarios activos/asientos **y** **<= 50** personas en toda la organización.
- **Fuera de la Concesión Adicional (licencia comercial):** Antes de la fecha de cambio, el uso en producción que supere cualquier límite agregado (`6/50` o `5/51`), así como el uso en producción para servicios alojados/gestionados, SaaS multi-tenant o reventa de marca blanca (incluso para 1 persona), queda fuera de la Concesión de Uso Adicional y requiere licencia comercial vía `support@im.codes`.
- **Fecha de cambio:** Se convierte a [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) 4 años después de la publicación de cada versión (`2030-11-26` para esta versión).

© 2026 [IM.codes](https://im.codes)
