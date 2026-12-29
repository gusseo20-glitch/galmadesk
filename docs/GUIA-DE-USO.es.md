# Guía de uso de GalmaDesk

Esta guía explica, paso a paso, cómo se usa GalmaDesk versión 1. Describe la aplicación **tal y como
está diseñada**; mientras el proyecto esté en desarrollo puede haber funciones que aún no estén
terminadas (el estado real está en el [README](../README.md#estado-del-proyecto)).

> Capturas de pantalla: pendientes de añadir.

Dos palabras que se repiten:

- **Equipo remoto**: el ordenador que se ve y se controla (el de la persona que recibe la ayuda).
- **Quien se conecta**: la persona que ve y controla ese equipo desde el suyo.

## Índice

1. [Antes de empezar: el servidor](#1-antes-de-empezar-el-servidor)
2. [La pantalla de inicio](#2-la-pantalla-de-inicio)
3. [Recibir ayuda](#3-recibir-ayuda)
4. [Ayudar a otra persona](#4-ayudar-a-otra-persona)
5. [Durante la sesión (quien se conecta)](#5-durante-la-sesión-quien-se-conecta)
6. [Acceso desatendido con contraseña](#6-acceso-desatendido-con-contraseña)
7. [Recientes y favoritos](#7-recientes-y-favoritos)
8. [Ajustes](#8-ajustes)
9. [El icono de la bandeja](#9-el-icono-de-la-bandeja)
10. [Si algo no funciona](#10-si-algo-no-funciona)

## 1. Antes de empezar: el servidor

Para que dos equipos se encuentren hace falta un **servidor de señalización**. Solo los presenta:
la pantalla y el teclado no pasan por él. No existe un servidor público de GalmaDesk, así que la
primera vez la aplicación te ofrece dos opciones:

- **Activar el servidor local.** Tu equipo hace de servidor para los demás ordenadores de tu misma
  red (casa, oficina). Es lo más rápido para empezar.
- **Escribir la URL de mi servidor.** Si alguien ya tiene uno (otro equipo de tu red con el servidor
  local activado, o un servidor instalado en Internet), pega aquí su dirección. Empieza por `ws://`
  o `wss://`.

Todos los equipos que quieran conectarse entre sí tienen que usar **el mismo servidor**.

### Usar el servidor local en tu red

1. En un equipo: *Ajustes › Red › Servidor local integrado › Activar el servidor en este equipo*.
2. Debajo aparece la **«Dirección para los demás equipos»**, por ejemplo
   `ws://192.168.1.20:42562/ws`. Cópiala.
3. En los demás equipos: *Ajustes › Red › URL del servidor*, pega la dirección y pulsa
   **Probar conexión**. Debe responder «El servidor responde correctamente».

A tener en cuenta:

- El equipo que hace de servidor tiene que estar encendido y con GalmaDesk abierto (puede estar
  minimizado en la bandeja).
- Si el cortafuegos pregunta, permite las conexiones en redes privadas. El puerto es el 42562 y se
  puede cambiar en el mismo apartado («El puerto ya está en uso» indica que hay que elegir otro).
- Si el router cambia la dirección IP de ese equipo, los demás tendrán que actualizar la URL.

Para conectar equipos de redes distintas, consulta [SELF-HOSTING.es.md](SELF-HOSTING.es.md).

## 2. La pantalla de inicio

Tiene dos mitades:

- **Este equipo**: tu **ID** de 9 dígitos (por ejemplo `123 456 789`), un botón para copiarlo y el
  estado de la conexión con el servidor: *En línea*, *Conectando…* o *Sin conexión*. También indica
  si el acceso desatendido está activado.
- **Controlar otro equipo**: el campo para escribir el ID del equipo remoto y el botón **Conectar**.

Debajo están las pestañas **Recientes** y **Favoritos**. El icono de engranaje abre los **Ajustes**.

El ID lo asigna el servidor la primera vez y es siempre el mismo mientras uses ese servidor. Con otro
servidor tendrás otro ID.

## 3. Recibir ayuda

1. Abre GalmaDesk y comprueba que el estado es *En línea*.
2. Dile tu **ID** a la persona que va a ayudarte (pulsa el botón de copiar para pegarlo en un
   mensaje). El ID no es un secreto: con él solo se puede *pedir* permiso.
3. Cuando esa persona se conecte verás la ventana **Solicitud de conexión**.

### La solicitud de conexión

La ventana muestra:

- El **ID** de quien llama. Es el dato fiable. El nombre aparece entre comillas («Dice llamarse…»)
  porque lo escribe la otra persona y podría ser cualquiera.
- Si es un **equipo conocido** (ya se conectó antes, con la fecha de la última vez), un **equipo
  nuevo**, o un equipo cuya **clave de identidad ha cambiado** (ver más abajo).
- El **código de seguridad** de 6 cifras. La otra persona ve el mismo en su pantalla. Si estáis
  hablando por teléfono, comparadlo: si coincide, la conexión es exactamente entre vosotros dos.
- Los **permisos** que vas a conceder, cada uno con su interruptor:
  - *Controlar ratón y teclado* (si lo quitas, solo podrá mirar),
  - *Sincronizar el portapapeles*,
  - *Transferir archivos*.
- «Recordar estos permisos para este equipo», para no tener que elegirlos la próxima vez.
- Una cuenta atrás: si no respondes (60 segundos, se puede cambiar), la solicitud **se rechaza sola**.

Pulsa **Aceptar** o **Rechazar**. Por seguridad, el botón marcado al abrirse la ventana es
«Rechazar», «Aceptar» tarda un segundo en activarse y la tecla Esc rechaza. Si rechazas, las
solicitudes de ese mismo equipo se rechazan sin avisarte durante un minuto.

**Acepta solo si esperabas esa conexión.** Si alguien te llama o te escribe sin que lo hayas pedido
y te mete prisa para que aceptes, es un engaño: rechaza.

### Si la clave de identidad ha cambiado

GalmaDesk recuerda la identidad de cada equipo que se ha conectado. Si un ID conocido aparece con
una identidad distinta, la solicitud lo avisa con claridad, todos los permisos salvo el de ver salen
desactivados y el botón pasa a ser «Aceptar de todos modos». Puede ser inocente (reinstalaron
GalmaDesk o cambiaron de ordenador), pero también puede ser alguien haciéndose pasar por ese equipo.
Confírmalo con la persona por otro medio antes de aceptar.

### Mientras te ayudan: el indicador

Durante toda la sesión hay un **indicador** pequeño siempre visible, por encima de las demás
ventanas. Muestra quién está conectado, el tiempo de sesión y si esa persona *controla este equipo*
o *solo ve la pantalla*. Desde él puedes:

- Activar o desactivar cada **permiso** al momento (por ejemplo, quitar el control mientras
  escribes una contraseña).
- Abrir el **chat** para escribirte con la otra persona.
- Pulsar **Desconectar** para terminar la sesión de inmediato.
- Contraerlo para que ocupe menos; cerrarlo no se puede mientras dure la sesión.

Quien está conectado **no puede manejar las ventanas de GalmaDesk** de tu equipo: ni el indicador,
ni la solicitud, ni los ajustes. Esas decisiones son siempre tuyas. El icono de la bandeja también
cambia mientras hay alguien conectado y permite desconectarle.

Los archivos que te envíen se guardan en la carpeta `GalmaDesk` dentro de tus Descargas.

En **macOS**, la primera vez el sistema pedirá los permisos de *Grabación de pantalla* y
*Accesibilidad*; GalmaDesk te muestra un botón para abrir los ajustes del sistema. En **Linux** hace
falta una sesión X11 (con Wayland, GalmaDesk avisa de que no puede ser controlado).

## 4. Ayudar a otra persona

1. Pídele su **ID** de 9 dígitos.
2. Escríbelo en **Controlar otro equipo** (puedes pegarlo con o sin espacios) y pulsa **Conectar**.
3. Se abre la ventana de la sesión con el mensaje **Esperando a que acepten** y el **código de
   seguridad**. Si estáis hablando, comprobad que veis el mismo número.
4. Cuando la otra persona acepta, aparece su pantalla.

Lo que puede pasar en lugar de eso:

| Mensaje | Qué significa |
|---|---|
| No encontramos ningún equipo con ese ID / no está conectado | El ID está mal escrito, el otro equipo no tiene GalmaDesk abierto o usa otro servidor. |
| Conexión rechazada | La otra persona ha pulsado «Rechazar». Avísale antes de reintentar. |
| Nadie ha respondido a la solicitud | Se acabó el tiempo sin respuesta. |
| Ya tiene una sesión en curso | Ese equipo solo admite una conexión entrante a la vez. |
| No acepta conexiones desde tu ID | Tu ID está en su lista de bloqueados o no está en su lista de permitidos. |
| La identidad de … ha cambiado | Ver el apartado siguiente. |

Si al conectar GalmaDesk avisa de que **la identidad del equipo ha cambiado**, la opción marcada es
«No conectar». Pregunta a la otra persona si ha reinstalado GalmaDesk o ha cambiado de equipo; solo
entonces elige «Confiar en la clave nueva».

## 5. Durante la sesión (quien se conecta)

La pantalla del equipo remoto ocupa la ventana. Mueve el ratón y escribe con normalidad. Al acercar
el ratón al **borde superior** aparece la **barra de la sesión** (puedes fijarla para que no se
oculte).

### Monitor

Si el equipo remoto tiene varias pantallas, el botón **Monitor** permite elegir cuál ves.

### Calidad

- **Automática**: equilibrio general.
- **Nítida**: mejor para leer texto.
- **Fluida**: mejor para vídeo y movimiento.
- **Ahorro de datos**: para conexiones lentas.

### Ajuste de tamaño

- **Ajustar a la ventana**: se ve la pantalla entera, reducida si hace falta.
- **Tamaño original**: sin escalar, con barras de desplazamiento si no cabe.
- **Rellenar la ventana**: ocupa toda la ventana aunque se deforme.

### Pantalla completa y atajos de teclado

En ventana, los atajos del sistema (Alt+Tab, la tecla Windows…) se quedan en **tu** equipo. En
**pantalla completa** se envían al equipo remoto. Para salir de pantalla completa usa
Ctrl+Alt+Mayús+F o mantén pulsada la tecla **Esc** un par de segundos.

El menú **Enviar combinación de teclas** envía combinaciones concretas sin salir de la ventana:
Ctrl+Alt+Supr, Alt+Tab, la tecla de sistema, Impr Pant y Alt+F4. (Ctrl+Alt+Supr no funciona si el
equipo remoto es Windows: es un límite de esta versión.)

Atajos de GalmaDesk durante la sesión (siempre **Ctrl+Alt+Mayús** más una letra):

| Atajo | Acción |
|---|---|
| Ctrl+Alt+Mayús+F | Pantalla completa |
| Ctrl+Alt+Mayús+T | Mostrar u ocultar la barra |
| Ctrl+Alt+Mayús+M | Monitor siguiente |
| Ctrl+Alt+Mayús+C | Chat |
| Ctrl+Alt+Mayús+A | Archivos |
| Ctrl+Alt+Mayús+I | Información de la conexión |
| Ctrl+Alt+Mayús+D | Desconectar |

### Si los dos teclados son distintos

En el mismo menú se elige el **modo de teclado**:

- **Automático** (recomendado): GalmaDesk decide según la distribución de teclado de cada equipo.
- **Físico**: se envía la tecla que pulsas; el equipo remoto decide qué letra es. Útil cuando los
  dos teclados son iguales, y para juegos o atajos.
- **Texto**: se envía el carácter que escribes. Útil cuando los teclados son distintos (por
  ejemplo, español e inglés) y lo que te importa es que salga la letra correcta.

### Portapapeles

Con el permiso activado, el **texto** que copias en un equipo se puede pegar en el otro. Solo texto
(hasta 1 MB), y solo mientras dura la sesión. El botón de la barra indica si está sincronizado.

### Archivos

El panel **Archivos** sirve para:

- **Enviar**: arrastra archivos al panel o pulsa «Elegir archivos…». Llegan a la carpeta
  `Descargas/GalmaDesk` del equipo remoto.
- **Traer**: explora las carpetas del equipo remoto y elige el archivo que quieres recibir. Se
  guarda en tu carpeta `Descargas/GalmaDesk`.

Cada transferencia muestra su progreso y se puede cancelar. Nunca se sobrescribe un archivo
existente: si el nombre ya existe se añade «(1)». Se transfieren dos archivos a la vez como máximo;
el resto espera su turno. Al terminar se comprueba que el archivo ha llegado íntegro.

### Chat

El panel **Chat** permite escribirse sin tocar el teclado del equipo remoto. En el equipo remoto la
conversación aparece en el indicador.

### Información de la conexión

Muestra el **código de seguridad**, si la conexión es **directa** entre los dos equipos o
**retransmitida** (a través de un servidor TURN, sigue cifrada), la latencia, la resolución, la
velocidad y la duración, y si el equipo es conocido o nuevo.

### Cuando te cambian los permisos

Si la otra persona activa o desactiva un permiso verás un aviso. Con el control desactivado aparece
«Solo puedes mirar». Los botones de lo que no está permitido quedan desactivados.

### Terminar

Pulsa **Desconectar** en la barra (o cierra la ventana). Si la conexión se corta, GalmaDesk intenta
recuperarla durante unos segundos; si no puede, la sesión termina y te ofrece «Volver a conectar».

## 6. Acceso desatendido con contraseña

Sirve para entrar en **tus propios equipos** cuando no hay nadie delante que pueda aceptar. Viene
desactivado.

### Activarlo (en el equipo al que quieres entrar)

1. *Ajustes › Seguridad › Acceso desatendido › Definir contraseña…*
2. Escribe una contraseña de **10 caracteres como mínimo** y repítela. El medidor indica si es
   débil o buena. Usa una que no utilices en ningún otro sitio.
3. Activa «Permitir acceso con contraseña».
4. Revisa los permisos que tendrán estas sesiones.

El equipo no guarda la contraseña, solo un «verificador» que permite comprobarla, y la contraseña no
se envía por la red.

### Entrar con contraseña (desde el otro equipo)

1. Escribe el ID y pulsa **Conectar**.
2. En la pantalla de espera pulsa **Usar la contraseña** y escríbela. Puedes marcar «Recordar la
   contraseña en este equipo» si el ordenador es solo tuyo.
3. Si aciertas, entras sin que nadie acepte. En el equipo remoto aparecen igualmente el indicador y
   una notificación de que alguien ha entrado con la contraseña.

Tras varios intentos fallidos hay que esperar antes de volver a probar, y la espera crece.

Para desactivarlo: desmarca «Permitir acceso con contraseña» o quita la contraseña. Consejos
importantes en [SEGURIDAD.es.md](SEGURIDAD.es.md#acceso-desatendido-úsalo-con-cabeza).

## 7. Recientes y favoritos

Los equipos a los que te has conectado aparecen en **Recientes**, con un punto que indica si están
*en línea*. Pulsa uno para volver a conectar. En el menú de cada fila:

- **Conectar solo para ver**: sin pedir el control.
- **Cambiar alias…**: ponle un nombre que reconozcas («Portátil de Andrés»).
- **Copiar ID**.
- **Olvidar la clave de este equipo**: úsalo cuando sepas que ha reinstalado GalmaDesk.
- **Quitar de la lista**.

La **estrella** lo añade a **Favoritos**. El buscador filtra por alias o por ID.

## 8. Ajustes

Los cambios se guardan solos.

### General

- **Idioma**: español o inglés.
- **Tema**: claro, oscuro o el del sistema.
- **Nombre del equipo**: el que verán los demás cuando te conectes a ellos.
- **Iniciar con el sistema**: GalmaDesk se abre en segundo plano al iniciar sesión.
- **Al cerrar la ventana**: minimizar a la bandeja (sigue disponible para recibir conexiones) o
  salir del todo.

### Seguridad

- **Acceso interactivo**: permitir o no las solicitudes que tú aceptas, y el **tiempo para
  responder** (30, 60 o 120 segundos).
- **Acceso desatendido**: ver el [apartado 6](#6-acceso-desatendido-con-contraseña).
- **Permisos por defecto**: los que salen marcados en cada solicitud.
- **Solo permitir estos IDs**: si añades alguno, nadie más podrá siquiera pedir conexión.
- **IDs bloqueados**: sus solicitudes se rechazan sin avisarte.
- **Equipos recordados**: la lista de identidades conocidas; puedes olvidar las que quieras.

### Red

- **Servidor de señalización**: la URL y el botón «Probar conexión».
- **Servidores ICE (STUN y TURN)**: ayudan a conectar equipos que están detrás de routers
  distintos. Normalmente los indica tu servidor y no hay que tocar nada.
- **Usar siempre retransmisión (TURN)**: oculta tu dirección IP al otro equipo, a cambio de algo de
  velocidad. Requiere un servidor TURN.
- **Servidor local integrado**: ver el [apartado 1](#1-antes-de-empezar-el-servidor).

### Pantalla

Valores por defecto para las sesiones que inicias: calidad, códec de vídeo, fotogramas por segundo,
ajuste de tamaño y si se abren a pantalla completa. Todo se puede cambiar durante cada sesión.

### Acerca de

La versión, el **ID** y la **huella de la clave** de este equipo, las licencias del software
incluido y el acceso a la carpeta de registros. GalmaDesk **no busca actualizaciones**: las
versiones nuevas se instalan a mano.

## 9. El icono de la bandeja

Con «minimizar a la bandeja», cerrar la ventana no cierra GalmaDesk: queda junto al reloj (en macOS,
en la barra de menús), listo para recibir conexiones. La primera vez te lo avisa con una
notificación. El icono cambia cuando hay alguien conectado. Su menú permite:

- Abrir GalmaDesk.
- Copiar tu ID.
- **Desconectar** a quien esté conectado.
- **Pausar las conexiones entrantes** (y reanudarlas).
- Abrir los Ajustes.
- **Salir de GalmaDesk**. Si hay una sesión activa, pide confirmación.

Si tu escritorio no tiene bandeja de iconos, la ventana no se oculta: se minimiza.

## 10. Si algo no funciona

- **«Sin conexión» en la pantalla de inicio.** Revisa la URL en *Ajustes › Red* y pulsa «Probar
  conexión». Con el servidor local, comprueba que el equipo que hace de servidor está encendido,
  con GalmaDesk abierto, y que los dos estáis en la misma red.
- **El ID no se encuentra.** Los dos equipos tienen que usar el mismo servidor, y el otro debe
  tener GalmaDesk abierto y *En línea*.
- **«No se ha podido establecer la conexión entre los dos equipos».** Algunas redes (empresas,
  hoteles, datos móviles) impiden las conexiones directas. Hace falta un servidor TURN: ver
  [SELF-HOSTING.es.md](SELF-HOSTING.es.md).
- **Veo la pantalla pero no puedo controlar.** La otra persona ha desactivado el control; o, en
  macOS, falta el permiso de Accesibilidad; o la ventana que intentas manejar es de GalmaDesk o,
  en Windows, se abrió «como administrador».
- **La imagen va a saltos.** Prueba la calidad «Ahorro de datos» o «Fluida».
- **Salen letras equivocadas.** Cambia el modo de teclado a «Texto».
- **En Linux no puedo recibir conexiones.** Inicia sesión con X11 («Xorg») en lugar de Wayland.

Para investigar un problema, *Ajustes › Acerca de › Abrir la carpeta de registros* abre la carpeta
con los registros de la aplicación.
