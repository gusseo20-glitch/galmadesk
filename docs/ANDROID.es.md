# GalmaDesk en Android: el visor

Una app para **ver y controlar un ordenador desde un teléfono o una tableta Android**. Usa el mismo
servidor y el mismo protocolo que la aplicación de escritorio, y la misma comprobación de seguridad:
el código de seis cifras que aparece en las dos pantallas.

> **Estado, sin adornos.** Esta app **todavía no se ha ejecutado nunca en un teléfono real ni en un
> emulador**, y el archivo APK **no se ha llegado a compilar** (la máquina donde se escribió no tiene
> acceso al repositorio de Google del que sale el sistema de compilación de Android). Lo que sí está
> probado es la parte web de la app —que es casi toda la app— en un navegador Chromium con tamaño de
> teléfono y pantalla táctil simulada, contra la aplicación de escritorio real. El detalle está en
> [Qué está probado y qué no](#qué-está-probado-y-qué-no). Hasta que alguien la pruebe en un
> teléfono, trátala como una versión preliminar.

## Qué hace y qué no hace

**Hace:**

- Conectarse a un equipo por su ID de 9 dígitos, con aceptación en el otro equipo o con la
  contraseña de acceso desatendido.
- Mostrar el código de seguridad de seis cifras para compararlo con el del otro equipo.
- Ver la pantalla remota, ampliarla con dos dedos y moverse por ella.
- Controlar el ratón con el dedo (dos modos: táctil directo y panel táctil) y escribir con el
  teclado del teléfono, con una fila de teclas especiales (Esc, Tab, Ctrl, Alt, Win, flechas, Supr,
  Ctrl+Alt+Supr).
- Chat con la persona del otro equipo.
- Recordar los equipos a los que te has conectado y **avisar si la clave de uno de ellos cambia**.

**No hace:**

- **El teléfono nunca es un equipo remoto.** Nadie puede ver ni controlar el teléfono con esta app:
  no tiene esa función, ni los permisos de Android que harían falta para tenerla.
- No transfiere archivos ni sincroniza el portapapeles (en esta versión).
- No guarda contraseñas de acceso desatendido: hay que escribirla cada vez. Un teléfono se pierde
  con más facilidad que un ordenador.
- No tiene modo oculto: en el equipo remoto se ve siempre el indicador de sesión, como con
  cualquier otra conexión de GalmaDesk.

**Permisos de Android:** solo uno, *acceso a Internet*. Ni cámara, ni micrófono, ni ubicación, ni
almacenamiento, ni servicios de accesibilidad. La app permite conexiones sin cifrar (`ws://`) con el
servidor porque el servidor integrado del PC, en una red local, no tiene certificado; por ese canal
solo viaja el aviso de «quiero conectarme». La sesión (pantalla, teclado, chat) va siempre cifrada
de extremo a extremo y se comprueba contra las claves de los dos dispositivos.

## Requisitos

- Android 8.0 o posterior.
- **Android System WebView 137 o posterior** (se actualiza desde Google Play como cualquier app).
  Si es más antiguo, la app lo dice al abrirse y no se registra: no intenta funcionar a medias.
- Un servidor de señalización de GalmaDesk al que lleguen el teléfono y el ordenador: el servidor
  integrado de un PC de tu red o uno propio (ver [SELF-HOSTING.es.md](SELF-HOSTING.es.md)).

## Instalar el APK

No está en Google Play. El APK se genera en GitHub (pestaña **Actions**, flujo **android**, artefacto
`galmadesk-viewer-debug-apk`) o se compila a mano ([más abajo](#compilar-el-apk)).

1. Copia `galmadesk-viewer-debug.apk` al teléfono (descarga, cable USB, tu nube…).
2. Ábrelo desde la app *Archivos*. Android avisará de que es de una **fuente desconocida**: pulsa
   *Ajustes*, activa *Permitir desde esta fuente* para la app con la que lo abres y vuelve atrás.
3. Pulsa *Instalar*. Si Play Protect pregunta, es porque la app no viene de la tienda; decide tú.
4. Abre **GalmaDesk**.

Es un APK **de depuración**, firmado con una clave de pruebas distinta en cada compilación: para
instalar una compilación más nueva hay que desinstalar antes la anterior (se pierden el ID y los
equipos recordados). No es un paquete para distribuir.

## Conectarte a un PC de tu misma Wi‑Fi (servidor integrado)

En el PC:

1. Abre GalmaDesk y ve a *Ajustes › Red › Servidor local integrado › Activar el servidor en este
   equipo*. Aparece la dirección para los demás dispositivos, por ejemplo
   `ws://192.168.1.20:42562/ws`.
2. Si el cortafuegos pregunta, permite las conexiones en redes privadas (puerto 42562).
3. Apunta el **ID** de 9 dígitos de la pantalla de inicio.

En el teléfono (conectado a la misma Wi‑Fi):

1. En **Servidor › Dirección del servidor** escribe esa dirección (vale sin el `/ws` final) y pulsa
   **Guardar y conectar**. Arriba debe aparecer **Conectado al servidor** y el ID del teléfono.
2. En **Controlar un equipo** escribe el ID del PC y pulsa **Conectar**.
3. En el PC aparece la solicitud, con el nombre del teléfono y un **código de seguridad**. Comprueba
   que es el mismo código que ves en el teléfono y, en el PC, pulsa **Aceptar**.
4. En unos segundos verás la pantalla del PC.

Con el acceso desatendido activado en el PC (*Ajustes › Seguridad*), en el paso 3 puedes pulsar en
el teléfono **Usar la contraseña** y escribirla: no hace falta que haya nadie delante del PC.

## Conectarte con un servidor propio

Igual, pero en **Dirección del servidor** va la de tu servidor, normalmente `wss://tu-dominio`.
Todos los dispositivos que se quieran encontrar tienen que usar **exactamente la misma dirección**.
Si el teléfono está en datos móviles y el PC detrás de un router, lo habitual es que haga falta un
servidor TURN configurado en el servidor (ver [SELF-HOSTING.es.md](SELF-HOSTING.es.md)).

## Gestos

Hay dos modos; se cambia con el botón del puntero de la barra superior.

**Táctil directo** (el dedo es el ratón):

| Gesto | Efecto en el equipo remoto |
| --- | --- |
| Tocar | Clic en ese punto |
| Tocar dos veces seguidas | Doble clic |
| Mantener pulsado y soltar | Clic derecho |
| Mantener pulsado y arrastrar | Arrastrar con el botón izquierdo (mover ventanas, seleccionar) |
| Arrastrar un dedo | Mueve el puntero; con la imagen ampliada, mueve la vista |
| Arrastrar dos dedos | Desplazar (rueda del ratón) |
| Tocar con dos dedos | Clic derecho |
| Pellizcar | Ampliar o reducir la vista (solo en el teléfono) |

**Panel táctil** (la pantalla hace de *touchpad*; se dibuja un puntero):

| Gesto | Efecto |
| --- | --- |
| Arrastrar un dedo | Mueve el puntero |
| Tocar | Clic donde está el puntero |
| Mantener pulsado y soltar | Clic derecho donde está el puntero |
| Mantener pulsado y arrastrar | Arrastrar con el botón izquierdo |
| Dos dedos / pellizco | Igual que en táctil directo |

**Teclado.** El botón del teclado abre el teclado del teléfono; lo que escribes llega como texto
(acentos, eñes y emojis incluidos; el corrector y el borrado funcionan). Encima aparece la fila de
teclas especiales. **Ctrl**, **Alt** y **Win** se quedan marcadas hasta la siguiente tecla: Ctrl y
luego «c» es Ctrl+C. Pulsar dos veces una de ellas la envía sola (dos veces **Win** abre el menú
Inicio).

**Botón Atrás de Android.** Cierra el chat o el teclado. Nunca corta una sesión en marcha: para eso
está el botón rojo **Desconectar**.

## Si la app dice que la clave ha cambiado

La primera vez que te conectas a un equipo, el teléfono recuerda su clave. Si más adelante ese mismo
ID se presenta con **otra clave**, la app se detiene antes de enviarle nada y te lo dice. Puede ser
inocente (reinstalaron GalmaDesk en ese equipo) o no (alguien se hace pasar por él). Pregunta a la
otra persona por otro medio antes de pulsar *Confiar en la clave nueva*.

## Límites conocidos

- No probada en ningún teléfono real (ver arriba).
- Sin archivos, sin portapapeles, sin elegir calidad de imagen ni monitor (se ve el monitor que
  esté mostrando el equipo remoto).
- El equipo remoto ve el teléfono como «Android · modelo». En el protocolo el teléfono se declara
  como plataforma `linux`, porque la versión 1 del protocolo solo conoce Windows, macOS y Linux.
- La clave de identidad del teléfono se guarda de forma que el código de la app no puede leerla ni
  exportarla, dentro del almacenamiento privado de la app. No usa el almacén de claves por hardware
  de Android: quien tenga acceso de administrador (*root*) al teléfono podría copiarla.
- Con contraseña, el teléfono hace un cálculo costoso a propósito; en teléfonos lentos puede tardar
  varios segundos y, si tarda demasiado, el equipo remoto da el intento por caducado.
- Si la app pasa a segundo plano, Android puede cortar la conexión al cabo de un rato.

## Qué está probado y qué no

Probado en la máquina de desarrollo (Linux, sin teléfono):

- **Criptografía y protocolo**: el código del visor se compara, resultado a resultado, con el de la
  aplicación de escritorio, y se enfrenta a un equipo remoto construido con el código de escritorio,
  incluidos los intentos de engaño (clave cambiada, firma falsa, descripción de sesión alterada,
  contraseña incorrecta, rebaja de contraseña a aceptación).
- **Extremo a extremo**: la parte web del visor en un Chromium con pantalla de teléfono y táctil
  simulado, contra la **aplicación de escritorio real** y un servidor real: registro, conexión por
  ID, mismo código en los dos lados, Aceptar en el PC, vídeo al tamaño de la pantalla remota, toque =
  clic en el punto exacto (también con la vista ampliada), doble clic, clic derecho, desplazamiento,
  texto, teclas especiales, chat en los dos sentidos, desconexión, acceso con contraseña y bloqueo
  por clave cambiada.
- **Conexión nativa**: el pequeño cliente de red escrito en Java que usa la app se compila y se
  prueba en un ordenador contra el servidor real.

No probado:

- La app instalada en Android: la ventana web (WebView) del sistema, el teclado real de Android, los
  gestos con dedos de verdad, la pantalla encendida, el botón Atrás, el vídeo en un teléfono.
- La compilación del APK y el flujo de GitHub que lo genera (no se ha ejecutado nunca).

## Compilar el APK

Hace falta Node 22.12 o posterior, JDK 17, el SDK de Android (plataforma 34) y Gradle 8.13 o
posterior. Desde la raíz del repositorio:

```sh
npm ci
npx vite build --config mobile/vite.config.ts --outDir "$PWD/mobile/android/app/src/main/assets/www"
gradle -p mobile/android assembleDebug
```

El APK queda en `mobile/android/app/build/outputs/apk/debug/app-debug.apk`. Instalarlo con el
teléfono conectado por USB y la depuración activada: `adb install -r <archivo.apk>`.

Para comprobar los permisos del paquete: `aapt2 dump permissions app-debug.apk` debe mostrar solo
`android.permission.INTERNET`.

### Cómo está hecha

- `mobile/src`: la app (web). Reutiliza de la aplicación de escritorio el protocolo, la conexión
  WebRTC del visor y las tarjetas de estado; lo que en el escritorio hace el proceso principal de
  Electron (identidad, registro, saludo cifrado, claves recordadas, contraseña) está en
  `mobile/src/engine` y `mobile/src/core`, sobre la criptografía del navegador.
- `mobile/android`: la envoltura Android, sin bibliotecas de terceros: una actividad con una ventana
  web que solo carga los archivos incluidos en el APK, y el cliente de red nativo. Este existe porque
  el servidor de GalmaDesk rechaza a propósito las conexiones hechas desde páginas web.
- Pruebas: `npx vitest run mobile` y `npm run test:e2e:isolated -- tests/e2e/mobile-viewer.spec.ts`.
