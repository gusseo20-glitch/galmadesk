# Seguridad en GalmaDesk

Un programa de escritorio remoto da a otra persona tus ojos y tus manos sobre un ordenador. Este
documento explica, sin tecnicismos innecesarios, de qué te protege GalmaDesk, de qué no puede
protegerte y qué conviene que hagas tú.

Describe el diseño de la versión 1. El proyecto está en desarrollo y **no ha pasado ninguna
auditoría de seguridad externa**; tenlo en cuenta antes de usarlo para algo delicado.

## Lo esencial en un minuto

- **Nadie entra sin tu permiso.** O aceptas la solicitud en pantalla, o has configurado tú una
  contraseña de acceso desatendido. No hay otra puerta.
- **Siempre se ve.** Mientras alguien está conectado hay un indicador encima de todas las ventanas
  y el icono de la bandeja cambia. No existe un modo oculto.
- **Tú mandas durante la sesión.** Puedes quitar permisos o desconectar con un clic. Quien está
  conectado no puede manejar las ventanas de GalmaDesk de tu equipo.
- **El servidor no ve nada de la sesión.** Pantalla, teclado, ratón, portapapeles, archivos y chat
  van cifrados de un equipo al otro.
- **El punto débil eres tú, no el cifrado.** El riesgo real es aceptar una conexión que no debías.

## Cómo se protege una conexión

1. **Cada equipo tiene una identidad.** La primera vez, GalmaDesk crea una clave secreta que no
   sale nunca del equipo (se guarda protegida con el almacén de claves del sistema cuando lo hay).
   El ID de 9 dígitos es solo un número de teléfono: lo asigna el servidor y no es secreto.
2. **Los dos equipos se identifican entre sí**, no ante el servidor. Cada uno demuestra que posee
   su clave firmando los datos de esa conexión concreta.
3. **El código de seguridad** (6 cifras, como `123 456`) se calcula a partir de las identidades de
   ambos y de datos aleatorios de esa conexión. Si alguien se hubiera puesto en medio, cada lado
   vería un código distinto.
4. **La sesión se cifra de extremo a extremo** con la misma tecnología que las videollamadas del
   navegador (WebRTC). GalmaDesk comprueba además que el canal cifrado pertenece de verdad a la
   identidad que se acaba de verificar, antes de mostrar imagen o aceptar una sola tecla.
5. **Los equipos conocidos se recuerdan.** La primera vez que conectas con un equipo, GalmaDesk
   guarda su identidad. Si más adelante el mismo ID aparece con otra, te avisa antes de continuar.

## Qué puede ver el servidor y qué no

El servidor de señalización es como una centralita: pone en contacto a dos equipos y se aparta.

| El servidor **sí** conoce | El servidor **no** puede |
|---|---|
| El ID y la clave **pública** de cada equipo | Ver la pantalla ni lo que se teclea |
| La dirección IP desde la que se conecta cada uno | Leer el portapapeles, los archivos ni el chat |
| Si un equipo está en línea | Conocer tu contraseña de acceso desatendido |
| Quién llama a quién y cuándo | Aceptar una conexión en tu nombre |
| La versión de la aplicación y el sistema operativo | Suplantar a un equipo sin que cambie el código de seguridad |

Un servidor malintencionado (o alguien que lo controle) sí podría: negarse a dar servicio, apuntar
quién habla con quién, o **intentar** colarse en medio de una conexión. Ese intento no pasa
inadvertido si comparáis el código de seguridad, y GalmaDesk lo detecta por sí solo cuando los dos
equipos ya se conocían.

Si la conexión directa entre los dos equipos no es posible, se usa un servidor **TURN** que reenvía
los datos. Los reenvía cifrados: ve cuánto se transmite y entre qué direcciones, no el contenido.

Con el **servidor local** en tu red, todo esto queda dentro de casa. Ten en cuenta que entre el
servidor local y los equipos se usa una dirección `ws://` (sin cifrar): alguien en tu misma red
podría ver quién llama a quién, aunque no el contenido de las sesiones. Un servidor en Internet debe
usar siempre `wss://`.

## Cómo comprobar el código de seguridad

Hazlo siempre que conectes por primera vez con un equipo, y siempre que GalmaDesk avise de un cambio
de identidad.

1. Habla con la otra persona por un medio distinto: una llamada de teléfono es lo ideal, porque
   reconoces su voz.
2. Quien se conecta ve el código en la pantalla «Esperando a que acepten» (y después en
   *Información de la conexión*). Quien recibe lo ve en la ventana «Solicitud de conexión».
3. Uno lo lee en voz alta y el otro lo compara.
4. **Si coincide**, nadie está escuchando ni puede manipular la sesión. **Si no coincide**, rechaza
   la conexión y no vuelvas a intentarlo con ese servidor hasta saber qué pasa.

El código cambia en cada conexión. No sirve mandarlo por el propio chat de GalmaDesk: tiene que ser
por un canal aparte.

## De qué te protege y de qué no

**Te protege de:**

- Que alguien que conoce tu ID entre sin que lo aceptes.
- Que el servidor, tu proveedor de Internet o alguien en la wifi vea o altere la sesión.
- Que alguien suplante a un equipo que ya conocías sin que te enteres.
- Que quien está conectado se conceda permisos a sí mismo, acepte otras conexiones o cambie los
  ajustes de seguridad: no puede pulsar ni escribir en las ventanas de GalmaDesk.
- Que prueben contraseñas de acceso desatendido sin límite: los intentos fallidos se frenan cada vez
  más.
- Que un archivo recibido sustituya a otro tuyo: lo recibido va a `Descargas/GalmaDesk` y nunca
  sobrescribe.

**No te protege de:**

- **Aceptar a quien no debes.** Si aceptas la conexión de un estafador y le das el control, podrá
  hacer en tu equipo lo mismo que tú. Ningún cifrado arregla eso.
- **Lo que haga la persona a la que diste permiso.** Con el control puede abrir tus documentos, tu
  correo o tu banco si tienes la sesión iniciada; con el permiso de archivos puede leer los
  archivos a los que tu usuario tiene acceso. Concede solo lo necesario y quédate mirando.
- **Un equipo ya comprometido.** Si alguno de los dos ordenadores tiene un programa malicioso,
  GalmaDesk no puede impedir que espíe.
- **Una contraseña de acceso desatendido débil o reutilizada.**
- **Que se sepa que usas GalmaDesk o con quién hablas**: eso lo ven el servidor y, en parte, la red.
- **Tu dirección IP**: en una conexión directa el otro equipo la conoce. Para evitarlo existe la
  opción «Usar siempre retransmisión (TURN)».

## Engaños habituales: cuándo rechazar

Los programas de escritorio remoto son la herramienta favorita de los falsos «servicios técnicos».
Rechaza la conexión si:

- Te han llamado o escrito **ellos**, sin que tú pidieras ayuda (el «banco», «Microsoft», «tu
  compañía de Internet»).
- Te meten prisa, te asustan o te piden que no cuelgues.
- Te piden que instales GalmaDesk solo para «comprobar» o «devolverte» algo.
- Te piden que abras la web de tu banco, leas un código que te llega por SMS o compres algo
  mientras están conectados.

Nadie legítimo necesita que le aceptes una conexión con urgencia. Ante la duda, pulsa
**Desconectar**, cuelga y llama tú al número oficial.

## Acceso desatendido: úsalo con cabeza

El acceso desatendido permite entrar con tu ID y una contraseña, sin que nadie acepte. Es cómodo
para tus propios equipos y es, a la vez, la función más delicada.

- **Actívalo solo donde lo necesites** y solo en equipos tuyos. Viene desactivado.
- **Contraseña larga y única** (mínimo 10 caracteres; mejor una frase de varias palabras). No la
  reutilices: si se filtra de otro sitio, es la llave de tu ordenador.
- GalmaDesk **no guarda la contraseña**, solo un verificador que no sirve para entrar, y la
  contraseña no viaja por la red: ni el servidor ni alguien que escuche pueden obtenerla ni
  probarla por su cuenta sin hablar con tu equipo.
- Los intentos fallidos **se frenan** progresivamente. Aun así, una contraseña corta acaba cayendo.
- Limita los **permisos** de las sesiones desatendidas a lo que uses de verdad.
- Si solo vas a entrar desde un equipo concreto, añade su ID a **«Solo permitir estos IDs»**.
- Cada entrada con contraseña muestra una **notificación** y el indicador. Si ves una que no
  esperabas: desconecta, cambia la contraseña y revisa el equipo.
- «Recordar la contraseña en este equipo» solo en ordenadores que no comparte nadie más.
- Si el equipo **al que entras** aparece con una identidad distinta de la que recordabas, GalmaDesk
  detiene el intento antes de enviar nada (también cuando usas contraseña) hasta que tú decidas
  si confías en la clave nueva.
- Un equipo con acceso desatendido debería tener el **bloqueo de pantalla** del sistema activado y
  el disco cifrado: GalmaDesk no sustituye a la seguridad del sistema.

## Otros consejos

- Durante una sesión, **desactiva el control** desde el indicador cuando vayas a escribir una
  contraseña, y cierra lo que no quieras que se vea.
- Concede el permiso de **archivos** solo cuando haga falta: da acceso de lectura a tus carpetas.
- Usa las listas de **IDs permitidos y bloqueados** si recibes solicitudes que no esperas, o
  **pausa las conexiones entrantes** desde la bandeja cuando no vayas a necesitar ayuda.
- Instala GalmaDesk solo desde una fuente de confianza. Los instaladores no están firmados (ver el
  [README](../README.md#avisos-al-instalar-programas-sin-firmar)), así que el sistema no puede
  avalar su origen por ti.
- Mantén actualizados el sistema operativo y GalmaDesk. No hay actualización automática.

## Límites conocidos de esta versión

- En **Windows**, GalmaDesk funciona como un programa normal de tu usuario: quien se conecta no
  puede manejar ventanas de administrador, avisos de control de cuentas ni la pantalla de bloqueo.
- Las partes específicas de **Windows y macOS** están escritas pero todavía no se han ejecutado en
  equipos reales.
- No hay grabación de sesiones ni registro de auditoría más allá de los registros locales.
- No se puede ocultar la pantalla ni bloquear el teclado del equipo remoto: quien esté delante ve
  todo lo que se hace. Es deliberado.

## Datos que guarda la aplicación

En la carpeta de datos de tu usuario: la configuración, la identidad del equipo (clave protegida
con el almacén de claves del sistema si existe), la lista de equipos conocidos, recientes y
favoritos, las contraseñas que hayas pedido recordar (protegidas del mismo modo) y los registros.
GalmaDesk no envía estadísticas de uso ni contacta con ningún servicio que no hayas configurado tú.

## Cómo avisar de un fallo de seguridad

Si crees haber encontrado una vulnerabilidad:

- **No la publiques con detalle** (en una incidencia pública, un foro o redes sociales) antes de
  que quienes mantienen el proyecto hayan podido corregirla.
- Usa el **canal privado de avisos de seguridad** del repositorio donde obtuviste GalmaDesk, si lo
  ofrece. El proyecto **todavía no tiene una dirección de contacto pública**; este apartado se
  actualizará cuando exista.
- Si recibiste GalmaDesk de una persona u organización que mantiene su propia distribución o su
  propio servidor, avísales a ellos directamente.
- Incluye la versión (*Ajustes › Acerca de*), el sistema operativo, los pasos para reproducirlo y
  qué podría conseguir un atacante. Quita de los registros cualquier dato personal antes de
  enviarlos.

Los detalles técnicos del protocolo están en [PROTOCOL.md](PROTOCOL.md) y
[ARCHITECTURE.md](ARCHITECTURE.md) (en inglés).
