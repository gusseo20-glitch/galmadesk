# GalmaDesk

**Ayuda a distancia, siempre con tu permiso.**

GalmaDesk es una aplicación de escritorio remoto: permite ver la pantalla de otro ordenador y manejar su
ratón y su teclado a través de la red, para ayudar a un familiar, atender a un compañero o usar tu
propio equipo desde otro sitio. La misma aplicación sirve para las dos cosas: **recibir ayuda** (tu
equipo es el que se controla) y **ayudar** (tú controlas el otro).

Tres ideas la definen:

- **Nadie entra sin permiso.** Cada conexión se acepta en pantalla, o usa una contraseña que tú has
  configurado a propósito. No existe ningún modo oculto: mientras alguien está conectado hay un
  indicador siempre visible y un botón para desconectarle.
- **Cifrado de extremo a extremo.** La imagen, el teclado, el ratón, el portapapeles y los archivos
  viajan cifrados directamente entre los dos equipos. El servidor solo ayuda a que se encuentren.
- **Tu propio servidor.** No hay un servidor público de GalmaDesk ni se envía ningún dato de uso a
  nadie. Usas el servidor integrado en tu red local o instalas el tuyo.

> Capturas de pantalla: pendientes de añadir cuando la interfaz esté terminada.

## Estado del proyecto

Versión **0.1.0, en pruebas**. Los instaladores de la última compilación están en la
[página de descargas](https://github.com/gusseo20-glitch/galmadesk/releases/tag/latest).

| Parte | Estado |
|---|---|
| Aplicación de escritorio (sesiones, control, portapapeles, archivos, chat, contraseña) | Hecha; pruebas automáticas en Linux |
| Instaladores para Linux, Windows y macOS (Intel y Apple Silicon) | Se compilan en cada cambio; **sin firmar** |
| Visor para Android (el móvil controla un PC) | Hecho; sin portapapeles ni archivos; APK con firma de pruebas |
| Servidor propio (Docker, o `scripts/install-server-simple.sh` en una red privada) | Hecho |
| Relé de vídeo (TURN) para redes restrictivas | Solo en el despliegue con Docker Compose y puertos abiertos |
| Actualizaciones automáticas | No hay |

## Qué podrás hacer (versión 1)

- Conectarte a otro equipo con su **ID de 9 dígitos**; la otra persona lo acepta en su pantalla.
- **Acceso desatendido** con contraseña, para tus propios equipos (desactivado de fábrica).
- Ver la pantalla y controlar ratón y teclado; elegir monitor, calidad de imagen y pantalla completa.
- Portapapeles de texto compartido, envío y recepción de archivos y chat de texto.
- Decidir qué puede hacer quien se conecta (controlar, portapapeles, archivos) y cambiarlo en
  cualquier momento durante la sesión.
- Lista de equipos recientes y favoritos, y aviso si la identidad de un equipo conocido cambia.
- Interfaz en español e inglés, tema claro y oscuro.

Lo que **no** incluye la versión 1: sonido, actualizaciones automáticas, contraseñas de un solo uso,
grabación de sesiones, bloquear la pantalla o el teclado de quien recibe la ayuda, aplicaciones para
móvil y varias conexiones entrantes a la vez.

## Cómo funcionan el permiso y la seguridad

1. Cada equipo tiene una **identidad** propia (una clave que no sale nunca de él) y un **ID** de
   9 dígitos que le asigna el servidor.
2. Cuando alguien escribe tu ID y pulsa «Conectar», en tu pantalla aparece una **solicitud de
   conexión** con su ID, si es un equipo conocido o nuevo, y un **código de seguridad** de 6 cifras.
   Tú eliges qué le permites y pulsas «Aceptar» o «Rechazar». Si no contestas, se rechaza sola.
3. El mismo código aparece en la pantalla de la otra persona. Si los dos veis el mismo número, nadie
   se ha colado en medio (ni siquiera el servidor). Compararlo por teléfono lleva cinco segundos.
4. Durante la sesión, un **indicador** permanece siempre a la vista en el equipo controlado. Desde
   él puedes quitar permisos o pulsar «Desconectar». Quien está conectado no puede cerrarlo ni
   manejar las ventanas de GalmaDesk.
5. El **servidor** solo presenta a los dos equipos. No recibe la imagen ni lo que tecleas, y no
   puede hacerse pasar por ninguno de los dos sin que el código de seguridad lo delate.

Explicado con más detalle, y con sus límites, en [docs/SEGURIDAD.es.md](docs/SEGURIDAD.es.md).

## Inicio rápido en casa (red local, sin servidor externo)

Necesitas dos ordenadores en la misma red (el mismo wifi o router), con GalmaDesk instalado en ambos.

1. **En uno de ellos** (mejor el que suela estar encendido) abre GalmaDesk y elige «Activar el
   servidor local». También está en *Ajustes › Red › Servidor local integrado*.
2. Apunta la **«Dirección para los demás equipos»** que aparece ahí. Tiene esta forma:
   `ws://192.168.1.20:42562/ws`.
3. **En el otro equipo** abre GalmaDesk, elige «Escribir la URL de mi servidor» y pega esa
   dirección (*Ajustes › Red › URL del servidor*). «Probar conexión» te dice si llega.
4. Cada equipo muestra ahora **su ID** en la pantalla de inicio.
5. En el equipo desde el que vas a ayudar, escribe el ID del otro en «Controlar otro equipo» y pulsa
   **Conectar**.
6. En el otro equipo aparece la solicitud: comprobad que el código de seguridad coincide y pulsa
   **Aceptar**.

Si el sistema pregunta si permite a GalmaDesk aceptar conexiones de red (cortafuegos), responde que
sí para redes privadas: el servidor local escucha en el puerto 42562.

El servidor local solo sirve dentro de tu red. Para conectar equipos que están en redes distintas
(por ejemplo, tu casa y la de un familiar) hace falta un servidor accesible desde Internet: mira
[Tu propio servidor](#tu-propio-servidor).

La guía completa, función por función, está en [docs/GUIA-DE-USO.es.md](docs/GUIA-DE-USO.es.md).

## Instalación

Todavía no hay descargas publicadas; los instaladores se generan desde el código (ver
[Desarrollo](#desarrollo)). Los nombres de archivo son los que produce el empaquetado.

### Avisos al instalar: programas sin firmar

Los instaladores de GalmaDesk **no están firmados** con un certificado de desarrollador de Microsoft
ni de Apple (cuestan dinero y exigen una entidad detrás). Por eso Windows y macOS muestran avisos al
abrirlos. Que aparezca el aviso es lo esperado; lo importante es que **solo instales archivos que
hayas obtenido de una fuente en la que confíes** (o que hayas generado tú).

### Linux

Para **recibir** conexiones hace falta una sesión gráfica **X11** (en el inicio de sesión suele
llamarse «Ubuntu en Xorg» o «GNOME sobre Xorg»). En una sesión Wayland, GalmaDesk solo puede
conectarse a otros equipos, no ser controlado.

- **Paquete `.deb`** (Debian, Ubuntu, Linux Mint…), recomendado:
  ```
  sudo apt install ./GalmaDesk-0.1.0-linux-amd64.deb
  ```
- **AppImage** (cualquier distribución, sin instalar):
  ```
  chmod +x GalmaDesk-0.1.0-linux-x86_64.AppImage
  ./GalmaDesk-0.1.0-linux-x86_64.AppImage
  ```
  No necesita `libfuse2`. En Ubuntu 24.04 y posteriores, si el AppImage no arranca y muestra un
  error que menciona el «sandbox», usa el paquete `.deb`: ese sistema restringe las aplicaciones
  que no se instalan desde un paquete.

### Windows (10 u 11, 64 bits)

> Los instaladores de Windows se generan correctamente, pero **aún no se han probado en un Windows
> real**.

- `GalmaDesk-Setup-0.1.0-x64.exe`: instalador. Se instala para tu usuario, sin pedir permisos de
  administrador, y te deja elegir la carpeta.
- `GalmaDesk-Portable-0.1.0-x64.exe`: versión portable, se ejecuta sin instalar.

Al abrirlo, **SmartScreen** mostrará «Windows protegió su PC». Pulsa **Más información** y después
**Ejecutar de todas formas**.

Límites en Windows: quien se conecta no puede manejar ventanas abiertas «como administrador», los
avisos de control de cuentas (UAC) ni la pantalla de bloqueo, y no se puede enviar Ctrl+Alt+Supr.

### macOS

> El paquete de macOS está configurado pero **nunca se ha construido ni probado**. Lo que sigue es
> el procedimiento previsto.

- `GalmaDesk-0.1.0-mac-arm64.dmg` para Mac con Apple Silicon; `GalmaDesk-0.1.0-mac-x64.dmg` para Mac
  con Intel. Abre el `.dmg` y arrastra GalmaDesk a Aplicaciones.
- **Gatekeeper** bloqueará el primer arranque porque la aplicación no está certificada por Apple.
  Intenta abrirla una vez, ve a *Ajustes del Sistema › Privacidad y seguridad*, baja hasta el aviso
  sobre GalmaDesk y pulsa **Abrir igualmente**. (En versiones antiguas de macOS: clic derecho sobre
  la aplicación › Abrir.)
- Para que te puedan ayudar, macOS pide dos permisos en *Privacidad y seguridad*: **Grabación de
  pantalla** (ver tu pantalla) y **Accesibilidad** (manejar ratón y teclado). Sin el segundo, quien
  se conecte solo podrá mirar. GalmaDesk te lleva a la pantalla correcta cuando hacen falta.

## Tu propio servidor

No existe un servidor público de GalmaDesk. Para usarlo entre redes distintas se instala el
**servidor de señalización** (un programa pequeño) en una máquina con dirección pública, y
opcionalmente un servidor TURN para las redes que no permiten conexiones directas. Las instrucciones
están en [docs/SELF-HOSTING.es.md](docs/SELF-HOSTING.es.md).

## Límites conocidos

- **No hay servidor público**: red local con el servidor integrado, o tu propio servidor.
- **Windows**: no se controlan ventanas con privilegios de administrador, avisos UAC ni la pantalla
  de bloqueo; no hay Ctrl+Alt+Supr.
- **macOS**: requiere los permisos de Grabación de pantalla y Accesibilidad.
- **Linux**: para ser controlado hace falta sesión X11; con Wayland solo se puede controlar a otros.
- **Una conexión entrante a la vez** por equipo.
- **Sin sonido** y **sin actualizaciones automáticas**: una versión nueva se instala a mano.
- El código de Windows y macOS está escrito a partir de la documentación oficial de cada sistema,
  pero el proyecto se desarrolla y se prueba en Linux: esas dos plataformas **no se han ejecutado
  todavía** en un equipo real.
- Instaladores sin firmar (ver [Avisos al instalar](#avisos-al-instalar-programas-sin-firmar)).

## Desarrollo

Requisitos: Node.js 22.12 o superior (se recomienda 24) y npm. En Linux, para las pruebas de extremo
a extremo: `xvfb`, `openbox` y `xdotool`.

```
npm ci                 # instalar dependencias
npm run dev            # aplicación en modo desarrollo
npm run typecheck      # comprobación de tipos
npm test               # pruebas unitarias
npm run test:e2e       # pruebas de extremo a extremo (Linux, Xvfb)
npm run build:server   # servidor de señalización en dist-server/
```

Empaquetado (los resultados quedan en `release/`):

```
npm run dist:linux     # AppImage + .deb
npm run dist:win       # instalador + portable de Windows (también desde Linux, sin Wine)
npm run dist:mac       # .dmg + .zip (solo en macOS)
npm run pack           # solo la carpeta de la aplicación, sin instaladores
npm run pack:e2e       # compilación de pruebas en release-e2e/ (no distribuir)
```

Para generar una distribución que ya apunte a tu servidor:
`GALMADESK_DEFAULT_SERVER=wss://tu-servidor.example/ws npm run dist:linux`.

Más detalles: [scripts/README.md](scripts/README.md) (empaquetado),
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) y [docs/PROTOCOL.md](docs/PROTOCOL.md) (en inglés).

## Documentación

- [Guía de uso](docs/GUIA-DE-USO.es.md)
- [Seguridad](docs/SEGURIDAD.es.md)
- [Montar tu propio servidor](docs/SELF-HOSTING.es.md)
- [Visor para Android](docs/ANDROID.es.md) (versión preliminar: aún no probada en un teléfono real)
- [Cambios de cada versión](CHANGELOG.md)
- [Short English overview](README.en.md)

## Licencia

El proyecto todavía no tiene una licencia de distribución definida. Las licencias del software de
terceros que incluye la aplicación están en [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
