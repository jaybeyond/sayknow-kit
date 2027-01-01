<div align="center">

<img src="public/sayo-logo.png" alt="Sayo, la mascota pulpo de SayKnow Kit" width="180" />

# SayKnow Kit

**Kit de IA en la barra de menú — traducción, chat y portapapeles en una sola ventana.**

`say` (decir) + `know` (saber) — díselo, lo entenderá al instante.

[한국어](README.ko.md) · [English](README.md) · [日本語](README.ja.md) · [中文](README.zh.md) · **Español** · [Français](README.fr.md) · [Deutsch](README.de.md) · [Tiếng Việt](README.vi.md)

[![macOS](https://img.shields.io/badge/macOS-11.0%2B-black?logo=apple)](https://www.apple.com/macos/) · [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows/)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## Resumen

SayKnow Kit funciona en macOS y Windows: aparece en la **barra de menú de macOS** o en la **bandeja del sistema de Windows**. Un atajo abre una pequeña ventana con las tres herramientas que usas a diario: **traducción**, **chat** e **historial del portapapeles**. Adiós a saltar entre pestañas y pegar texto.

**Varios proveedores** en la misma ventana: OpenRouter, NVIDIA, Z.AI, inicio de sesión con Claude, Codex, Gemini, Grok o Cursor, y cualquier endpoint personalizado compatible con OpenAI. Solo con OpenRouter ya tienes acceso a más de 360 modelos (GPT-4o, Claude, Gemini, Llama, etc.) con una única clave.

## Funciones

- 🌞 **Pestaña de herramientas** — en macOS controla el brillo de las pantallas (DDC/CI para externas; IOKit para la retroiluminación integrada cuando sea compatible). En los Mac compatibles más recientes donde IOKit no está disponible, usa la automatización de Accesibilidad del Centro de control. Tanto IOKit como la automatización del Centro de control son funciones exclusivas de macOS; las capacidades DDC externas dependen del hardware.
- 📊 **Estado del sistema** — CPU, memoria y disco del sistema; en macOS (Apple Silicon) también muestra la temperatura del SoC leída con sensores sin privilegios. Aparece como «no disponible» en Windows y cuando no hay un sensor fiable.
- 📈 **Última hora y apps que más consumen** — gráficas pequeñas de CPU, GPU, memoria, temperatura y red, y las cinco apps que más CPU y memoria usan. El historial se acumula con la pestaña de herramientas abierta, y también con la ventana cerrada si hay una lectura o alerta activa
- 🔔 **Lectura en la barra de menús y alertas** — una cifra (CPU, memoria, GPU o temperatura) junto al icono en macOS, y notificaciones por CPU saturada, poca memoria, temperatura alta, poco espacio en disco y batería baja. Se activan en Ajustes → Monitor del sistema; solo mientras alguno está activo se mide cada 5 segundos con la ventana cerrada
- 📊 **Uso (en la pestaña de herramientas)** — Claude Code, Codex y SayKnow CLI leídos de los registros de sesión que ya escriben en local. Muestra el bloque de facturación de 5 h (tiempo restante y ritmo de consumo) y los porcentajes reales de 5 h y semanales que registra la CLI, con su hora de reinicio. Una ventana ya reiniciada aparece tachada y nunca como tu nivel actual. Sin red y sin inicio de sesión adicional
- 🧮 **Límites de la app de Claude** — lee sin configurar nada los límites de 5 h y semanales que registra la app de escritorio de Claude. Solo usa la cuenta con la que está Claude Code; las horas de reinicio se estiman a partir del historial y se marcan como aproximadas
- 📋 **Pestaña de portapapeles** — historial capturado en segundo plano, buscable por texto y notas, con apuntes escritos a mano en la misma lista, fijado, envío a traducir y borrado en dos niveles. Vacíos, cadenas tipo OTP y bloques de clave PEM nunca se guardan. Lo que un gestor de contraseñas marca para no registrar (macOS y formatos de privacidad de Windows) ni se lee ni se sincroniza
- 🖥️ **Pantalla compartida y control remoto LAN (Herramientas › Remoto)** — comparte y controla equipos macOS o Windows en la misma red local mediante TLS 1.3 (UDP 47830, TCP 47831, solo IPv4, una sesión activa a la vez). El primer emparejamiento usa un PIN único de 6 dígitos (SPAKE2) y puede recordar el dispositivo en `remote-trusted.json` (`0600`) para reconexión en 1 clic y aprobación automática opcional (desactivada por defecto). Incluye interruptor único de sincronización de portapapeles (desactivado por defecto; el texto recibido no entra en historial ni en Win+V), indicador siempre visible, desconexión desde la bandeja y atajo de corte (`Ctrl+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`). El modo host requiere macOS 12.3+ (Grabación de pantalla, Accesibilidad y Red local) o Windows 10 1703+ (ediciones N/KN requieren Media Feature Pack; permite el firewall solo en redes privadas)
- 💬 **Pestaña de chat (Estándar y Modo Código)** — preguntas y respuestas ligeras en la misma ventana, barra lateral multi-conversación y acciones por mensaje; cambia al instante desde Ajustes o el menú desplegable de ajustes (`⚙️`) al modo agente local Sayknow-CLI (`skc`) con selección de carpeta, diffs en línea, bash, `/skill:`, aprobaciones e instalación en 1 clic de `skc`. El selector de modelos con barra lateral de proveedores permite buscar modelos, ajustar el nivel de razonamiento e iniciar sesión en nuevos proveedores (OAuth o clave API) sin salir del menú, además de adjuntar archivos e imágenes arrastrándolos, pegándolos o con el botón de clip
- 🤖 **Multi-proveedor** — OpenRouter / NVIDIA / Z.AI / inicio de sesión OAuth / cualquier endpoint compatible con OpenAI
- 📐 **Modo compacto horizontal** — 720×240 lado a lado, pensado para tenerlo siempre abierto
- 🪟 **Cambio de tamaño** — alterna compacto ↔ normal desde la cabecera
- ⚡ **Traducción automática** — 1,5 s después de parar de escribir
- ⌨️ **Modo manual** — solo con `⌘⏎` (macOS), `Ctrl+Enter` (Windows) o el botón Traducir (ahorra coste)
- 🪄 **Refinar** — Formal / Casual / Corto / Negocios / Literal + prompt libre
- 🌐 **OpenRouter BYOK** — combobox con búsqueda en 360+ modelos
- 🟩 **NVIDIA** — modelos de build.nvidia.com (DeepSeek, Kimi, Nemotron…), clave `nvapi-`
- 🧠 **Z.AI (GLM)** — GLM con la API de pago por uso o el GLM Coding Plan; cada proveedor guarda su propia clave
- 🔁 **Modelo de respaldo** — OpenRouter reintenta si el principal falla
- ⏹ **Detener** — cancela una llamada en curso
- 📋 **Pegado automático** — `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) rellena la entrada con el portapapeles
- 🕘 **Historial** — buscable, fija entradas para conservarlas
- 📌 **Fijar ventana** — desactiva el auto-ocultar
- 📚 **Glosario** — traducciones consistentes para nombres y términos propios
- ✏️ **Prompt del sistema personalizable**
- 💰 **Seguimiento de uso** — tokens y coste diarios/mensuales
- 🌓 **Claro / oscuro / sistema** — sigue el tema del SO
- 🌍 **8 idiomas de interfaz** — detección automática
- 🔄 **36 idiomas de traducción**
- 🔒 **Almacenamiento seguro** — credenciales en el almacén del sistema (macOS Keychain / Windows Credential Manager)
- 🧹 **Limpieza en la app (macOS)** — requiere Mole **1.38.1**, cuyo comportamiento no interactivo y sin autenticación está verificado. No abre Terminal ni un shell de login: ejecuta una tarea a la vez con permisos de usuario y omite las que exigen administrador. Otras versiones se rechazan hasta verificarlas. La vista previa no borra nada (Mole sí puede escribir su propio informe). La limpieza real modifica archivos y ajustes del usuario. Al agotarse el tiempo o al salir, solo termina su propio grupo de procesos.
- 🗑️ **Eliminación de apps (macOS)** — lista las apps con Mole y muestra los datos relacionados que coinciden exactamente con su ID de paquete (cachés, preferencias, estado guardado, WebKit, Application Support). Solo la app y los elementos relacionados que marques van a la Papelera; ninguno viene marcado. Rechaza apps en ejecución, del sistema o protegidas, y nunca borra de forma permanente.
- 📶 **Prueba de velocidad (macOS 12+)** — mide descarga, subida y latencia en reposo contra los servidores de prueba de Apple con `networkQuality`, incluido en macOS. Solo se ejecuta al pulsar Iniciar prueba, está en Herramientas › Estado, muestra en vivo la descarga y la subida en dos indicadores durante unos 20 segundos, consume unos cientos de MB y se puede cancelar.
- 🆕 **Comprobación de versión** — una vez al día consulta la última publicación en GitHub, marca el engranaje y enlaza a su página con los checksums. Nunca instala nada por su cuenta: en macOS la firma es ad hoc y en Windows no hay firma, así que descargar sigue siendo una decisión tuya.

## Requisitos

- macOS 11.0 (Big Sur) o superior en Apple Silicon (aarch64)
- Windows 10/11 en x64
- Clave API de OpenRouter — [openrouter.ai/keys](https://openrouter.ai/keys)

## Instalación

### macOS — DMG

1. Descarga el DMG macOS aarch64 de la [versión oficial en GitHub Releases](https://github.com/jaybeyond/sayknow-kit/releases).
2. Abre el DMG y arrastra SayKnow Kit.app a `/Applications`.
3. La aplicación v0.5.0 solo lleva una firma **ad hoc**, sin Developer ID ni notarización; las advertencias de Gatekeeper son esperadas.
4. macOS 13+ ya no acepta el atajo del clic derecho: ábrela una vez y luego usa **Ajustes del Sistema → Privacidad y seguridad → Abrir igualmente**. O ejecuta `xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"`. Si la abres desde el DMG, macOS la ejecuta desde una copia temporal de solo lectura donde el permiso de accesibilidad nunca se guarda. Si macOS sigue pidiendo accesibilidad tras concederla, la entrada guardada ya no coincide con la firma ad hoc actualizada: ejecuta `tccutil reset Accessibility com.sayknow.app` y reinicia la app.
5. Verifica el archivo `SHA256SUMS.txt` publicado junto a la versión antes de abrirlo.

### Windows — EXE o MSI

1. Descarga el instalador NSIS `.exe` o el instalador MSI `.msi` x64 de la versión oficial en GitHub Releases.
2. Windows SmartScreen puede mostrar una advertencia porque v0.5.0 no está firmado; es normal. No hay Authenticode.
3. Verifica `SHA256SUMS.txt` antes de ejecutar el instalador y sigue el asistente.
4. Para desinstalar, usa **Configuración → Aplicaciones → Aplicaciones instaladas → SayKnow Kit → Desinstalar**.

Para desinstalar en macOS, elimina SayKnow Kit.app de `/Applications` y borra sus datos del Keychain si ya no los necesitas.

Descarga únicamente desde la versión oficial de [GitHub Releases](https://github.com/jaybeyond/sayknow-kit/releases).

### Opción 2 — Compilar desde el código

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
```

## Uso

1. En macOS aparece un icono en la barra de menú; en Windows, en la bandeja del sistema. La aplicación permanece allí y puede abrirse desde el menú.
2. Haz clic en el icono → introduce la clave de OpenRouter → **Conectar y empezar**. La clave se guarda en el almacén de credenciales del sistema.
3. Haz clic en el icono o usa `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) para abrir la ventana → escribe → traducción automática 1,5 s después. Clic derecho en el icono para salir.

### Atajos

| Atajo | Acción |
|---|---|
| `⌃⌥⌘S` (macOS) | Abrir/cerrar la ventana (global) |
| `Ctrl+Alt+Shift+S` (Windows) | Abrir/cerrar la ventana (global) |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | Abrir directamente en Traducir / Chat / Portapapeles / Herramientas (global) |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | Nuevo apunte desde cualquier lugar (global) |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | Cambiar de pestaña |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | Todos los atajos — Ajustes → Atajos |
| `⌘⏎` (macOS) / `Ctrl+Enter` (Windows) | Traducir al instante (modo manual) |

### Ajustes (ventana aparte)

⚙️ → **Ajustes** abre una ventana con barra lateral:
- **General** — modo, portapapeles, pin, tema, idioma de la app
- **Atajos** — todos los atajos agrupados por dónde funcionan; marca las teclas globales que ya usa otra app
- **Conexión** — modelo principal/respaldo, cerrar sesión
- **Glosario** — pares de términos
- **Prompt del sistema** — editar prompts de traducción/refinar
- **Uso** — tokens y coste
- **Acerca de**

## Seguridad

La clave API es una credencial facturable y se guarda únicamente en el almacenamiento seguro del sistema:

- macOS **Keychain** y Windows **Credential Manager**
- Nunca se almacena en texto plano ni se deriva del inicio de sesión
- Descarga solo desde GitHub Releases oficial y verifica `SHA256SUMS.txt`
- La aplicación macOS v0.5.0 usa firma ad hoc sin Developer ID ni notarización; los instaladores de Windows no tienen firma Authenticode. Las advertencias de Gatekeeper y SmartScreen son esperadas.

## Licencia

[MIT](LICENSE) — más detalles en el [README en inglés](README.md)
