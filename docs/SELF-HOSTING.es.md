# Tu propio servidor de GalmaDesk

Esta guía explica cómo poner en marcha el servidor que necesitan los equipos con GalmaDesk para
encontrarse. Está pensada para alguien que no se dedica a esto: cada paso dice qué hay que escribir
y qué deberías ver.

Los ejemplos usan nombres y direcciones de ejemplo (`galmadesk.example.com`, `203.0.113.10`).
Cámbialos siempre por los tuyos.

**Contenido**

1. [Qué es el servidor y qué puede ver](#1-qué-es-el-servidor-y-qué-puede-ver)
2. [Solo en tu red local: no necesitas instalar nada](#2-solo-en-tu-red-local-no-necesitas-instalar-nada)
3. [Servidor en Internet con Docker, paso a paso](#3-servidor-en-internet-con-docker-paso-a-paso)
4. [El certificado (TLS)](#4-el-certificado-tls)
5. [Comprobar que funciona](#5-comprobar-que-funciona)
6. [Decirle a GalmaDesk que use tu servidor](#6-decirle-a-galmadesk-que-use-tu-servidor)
7. [Actualizar y hacer copia de seguridad](#7-actualizar-y-hacer-copia-de-seguridad)
8. [Otras formas de instalarlo](#8-otras-formas-de-instalarlo)
9. [Problemas frecuentes](#9-problemas-frecuentes)
10. [Qué se ha probado de esta guía](#10-qué-se-ha-probado-de-esta-guía)

---

## 1. Qué es el servidor y qué puede ver

Para conectar dos equipos, GalmaDesk necesita que primero «se encuentren». De eso se encarga el
**servidor de señalización**: apunta qué equipos están conectados, dice si un equipo está en línea y
pasa de uno a otro los mensajes con los que acuerdan la conexión. Una vez acordada, la sesión
(pantalla, teclado, ratón, archivos, portapapeles, chat) viaja **directamente entre los dos
equipos, cifrada de extremo a extremo**, y el servidor ya no interviene.

A veces dos equipos no consiguen hablarse directamente (redes de empresa, algunos routers, datos
móviles). Para esos casos la instalación incluye un segundo programa, **coturn**, que hace dos cosas:

- **STUN**: le dice a cada equipo cuál es su dirección pública, para que intenten la conexión directa.
- **TURN**: si la conexión directa no es posible, retransmite la sesión. Lo que retransmite sigue
  cifrado de extremo a extremo: coturn solo ve paquetes ilegibles.

No existe un servidor público de GalmaDesk: o usas el modo de red local (apartado 2) o instalas el
tuyo (apartado 3).

### Lo que el servidor puede ver

- La dirección IP de cada equipo conectado, la versión de la aplicación y el sistema operativo.
- El ID de cada equipo y su clave pública (es lo único que guarda en disco: la lista «ID ↔ clave»).
- Cuándo está en línea cada equipo y a qué IDs pregunta si están en línea.
- Qué equipo intenta conectar con qué otro, y cuándo.
- Los mensajes con los que los dos equipos acuerdan la conexión pasan por él. Contienen datos
  técnicos (por ejemplo, el nombre del equipo y las direcciones de red candidatas). El servidor los
  reenvía sin interpretarlos y **no los guarda ni los escribe en sus registros**: en los registros
  solo aparecen el tipo de mensaje, los IDs y el tamaño.

### Lo que el servidor no puede ver ni hacer

- **No ve la pantalla, ni lo que tecleas, ni los archivos, ni el portapapeles, ni el chat.**
- **No conoce tu contraseña de acceso desatendido**: nunca sale de tu equipo ni viaja por la red.
- **No puede aceptar una conexión por ti.** Quien acepta es la persona que está delante del equipo
  (o la contraseña que tú hayas configurado).
- **No puede hacerse pasar por un equipo que ya conoces sin que se note**: cada equipo comprueba la
  clave del otro, y GalmaDesk avisa si la clave de un equipo conocido cambia.
- No envía datos a terceros, ni estadísticas, ni busca actualizaciones.

Lo que sí depende de quien administra el servidor: que esté disponible. Si el servidor se apaga, los
equipos no pueden iniciar conexiones nuevas (las sesiones ya abiertas siguen funcionando).

---

## 2. Solo en tu red local: no necesitas instalar nada

Si todos los equipos están en la misma red (tu casa, una oficina), GalmaDesk trae el servidor
incorporado. Se tarda dos minutos:

1. Elige un equipo que vaya a estar encendido. En él abre
   *Ajustes › Red › Servidor local integrado › Activar el servidor en este equipo*.
2. Debajo aparece la **«Dirección para los demás equipos»**, parecida a
   `ws://192.168.1.20:42562/ws`. Cópiala.
3. En cada uno de los demás equipos: *Ajustes › Red › URL del servidor*, pega la dirección y pulsa
   **Probar conexión**. Debe responder «El servidor responde correctamente».

Ten en cuenta:

- El equipo que hace de servidor tiene que estar encendido y con GalmaDesk abierto (puede estar en
  la bandeja del sistema).
- Si el cortafuegos del sistema pregunta, permite a GalmaDesk recibir conexiones en redes privadas
  (puerto 42562, TCP).
- Si el router cambia la dirección de ese equipo, la dirección del paso 2 cambia también. Lo más
  cómodo es reservarle una dirección fija en el router.
- Este modo es para redes de confianza: la dirección empieza por `ws://`, es decir, la parte de
  «encontrarse» va sin TLS. La sesión en sí va cifrada de extremo a extremo igualmente.

Si necesitas conectar equipos que están en redes distintas (tu casa y la de un familiar, por
ejemplo), sigue con el apartado 3.

---

## 3. Servidor en Internet con Docker, paso a paso

### Qué necesitas

- **Un servidor con Linux y dirección IP pública** (un VPS pequeño sirve: 1 CPU y 1 GB de memoria
  dan para miles de equipos conectados). Necesitas poder entrar por SSH como administrador.
- **Un nombre de dominio** o subdominio que puedas apuntar a ese servidor, por ejemplo
  `galmadesk.example.com`.
- **Docker** con el complemento *Compose* instalado en el servidor. Compruébalo con:

  ```sh
  docker --version
  docker compose version
  ```

  Si alguno de los dos falla, instala Docker siguiendo la documentación oficial de Docker para tu
  distribución antes de continuar.

### Paso 1: apunta el dominio al servidor

En el panel de tu proveedor de dominios crea un registro **A** con el nombre que hayas elegido
(`galmadesk`) y la dirección IP pública del servidor (`203.0.113.10` en este ejemplo). Si tu servidor
tiene IPv6, puedes añadir también un registro **AAAA**.

Espera unos minutos y compruébalo desde tu ordenador:

```sh
ping galmadesk.example.com
```

Debe responder la IP de tu servidor. No sigas hasta que sea así: el certificado del paso 5 depende
de ello.

### Paso 2: abre los puertos en el cortafuegos

| Puerto | Protocolo | Para qué |
|---|---|---|
| 80 | TCP | Obtener y renovar el certificado; redirige a HTTPS |
| 443 | TCP | Conexión de los equipos con el servidor (`wss://`) |
| 3478 | UDP y TCP | STUN y TURN (coturn) |
| 49160–49359 | UDP | Sesiones retransmitidas por TURN |

Con `ufw` (Ubuntu, Debian) sería:

```sh
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 3478
sudo ufw allow 49160:49359/udp
```

Muchos proveedores tienen además **su propio cortafuegos en el panel web** («grupos de seguridad»,
«firewall»). Si es tu caso, abre ahí los mismos puertos.

El puerto 42562, en el que escucha el servidor de señalización dentro de Docker, **no** se abre: solo
se llega a él a través del 443.

### Paso 3: copia GalmaDesk al servidor

Copia la carpeta del proyecto GalmaDesk al servidor (con `scp`, `rsync` o como te resulte más
cómodo) y entra en su subcarpeta `docker`:

```sh
cd galmadesk/docker
```

Todas las órdenes `docker compose` de esta guía se escriben desde esa carpeta.

### Paso 4: escribe tu configuración

```sh
cp .env.example .env
openssl rand -hex 32
```

La segunda orden muestra una clave aleatoria larga. Abre el archivo `.env` con un editor
(`nano .env`) y rellena dos líneas:

```sh
GALMADESK_DOMAIN=galmadesk.example.com
TURN_SECRET=pega-aquí-la-clave-que-acabas-de-generar
```

- `GALMADESK_DOMAIN` es tu dominio, sin `https://` ni barras.
- `TURN_SECRET` es una clave que comparten el servidor de señalización y coturn para generar
  credenciales temporales. No sale de esa máquina y no tienes que escribirla en ningún otro sitio.

> **Por qué importa el dominio.** Cuando un equipo se registra en el servidor, firma con su clave el
> **nombre del servidor** al que cree estar conectándose. El servidor solo acepta registros firmados
> para su propio nombre; así, otro servidor no puede reutilizar ese registro para hacerse pasar por
> tu equipo. Para que esta protección funcione, el servidor tiene que saber cómo se llama: por eso
> los archivos de Docker le pasan siempre `GALMADESK_DOMAIN`. Si cambias de dominio, cambia el
> `.env` y reinicia (`docker compose up -d`).

### Paso 5: arranca

```sh
docker compose up -d --build
```

La primera vez tarda unos minutos: descarga las imágenes y construye la del servidor. Arrancan tres
servicios:

| Servicio | Qué hace |
|---|---|
| `server` | El servidor de señalización de GalmaDesk |
| `caddy` | Recibe las conexiones en el puerto 443, obtiene el certificado y las pasa a `server` |
| `coturn` | STUN y TURN |

Mira el estado:

```sh
docker compose ps
```

Los tres deben aparecer como `running`, y `server` además como `(healthy)` al cabo de medio minuto.

Los servicios se reinician solos si fallan y al reiniciar la máquina (siempre que Docker esté
configurado para arrancar con el sistema, que es lo habitual).

---

## 4. El certificado (TLS)

No tienes que hacer nada: **Caddy pide el certificado él solo** la primera vez que arranca y lo
renueva antes de que caduque. Para que pueda hacerlo:

- el dominio tiene que apuntar ya a tu servidor (paso 1), y
- los puertos 80 y 443 tienen que estar abiertos desde Internet (paso 2).

Puedes ver cómo lo obtiene con:

```sh
docker compose logs caddy
```

Busca una línea con `certificate obtained successfully`. Si en su lugar ves errores repetidos,
revisa los dos puntos anteriores (y el apartado 9).

Gracias al certificado, la dirección de tu servidor empieza por `wss://`: la conversación entre cada
equipo y el servidor va cifrada, y cada equipo comprueba que habla con tu dominio y no con otro.

---

## 5. Comprobar que funciona

**Desde cualquier ordenador**, abre en el navegador (o con `curl`):

```sh
curl https://galmadesk.example.com/health
```

Debe responder algo así:

```json
{"status":"ok","service":"galmadesk-signaling","version":"0.1.0","protocol":1,"uptimeSec":42,"connections":0,"online":0}
```

`connections` y `online` dicen cuántos equipos hay conectados en ese momento. Esa página no muestra
nada que identifique a un equipo o a una persona.

**En el servidor**, mira el arranque:

```sh
docker compose logs server
```

Debe haber una línea `"msg":"listening"` en la que `publicNames` contiene tu dominio. Si aparece un
aviso (`"level":"warn"`) que dice `no public name configured`, el archivo `.env` no se está leyendo:
comprueba que está en la carpeta `docker` y que se llama exactamente `.env`.

**Desde GalmaDesk**, sigue el apartado 6 y pulsa **Probar conexión**.

**Para comprobar la retransmisión (TURN)**: en un equipo activa *Ajustes › Red › Usar siempre
retransmisión (TURN)* y conéctate a otro. Si la sesión se establece, TURN funciona. Después
desactívalo: la conexión directa es más rápida.

---

## 6. Decirle a GalmaDesk que use tu servidor

En **cada equipo**:

1. Abre *Ajustes › Red*.
2. En **URL del servidor** escribe:

   ```
   wss://galmadesk.example.com/ws
   ```

3. Pulsa **Probar conexión**. Debe responder «El servidor responde correctamente».

Todos los equipos que quieran conectarse entre sí tienen que usar **el mismo servidor**. El ID de
cada equipo lo asigna el servidor: al cambiar de servidor, el equipo tendrá un ID distinto.

No hace falta configurar nada en «Servidores ICE (STUN y TURN)»: tu servidor entrega a cada equipo la
dirección de coturn y unas credenciales temporales (por defecto válidas una hora, que la aplicación
renueva sola).

---

## 7. Actualizar y hacer copia de seguridad

### Lo único que hay que guardar: el registro

El servidor solo guarda una cosa: el **registro**, la lista de qué ID corresponde a qué clave
pública. Está en un volumen de Docker llamado `galmadesk_registry`.

Si el registro se pierde, no se pierde ningún dato personal, pero **todos los equipos recibirán un ID
nuevo** la próxima vez que se conecten y habrá que volver a apuntar los IDs. Por eso conviene
copiarlo de vez en cuando.

Hacer una copia (el servidor se detiene unos segundos):

```sh
docker compose stop server
docker run --rm -v galmadesk_registry:/data:ro -v "$PWD":/copia node:24-slim \
  tar czf /copia/registro-galmadesk.tgz -C /data .
docker compose start server
```

Queda un archivo `registro-galmadesk.tgz` en la carpeta actual. Guárdalo fuera del servidor.

Restaurar una copia (por ejemplo, en un servidor nuevo, después del paso 4 y **antes** de arrancar
por primera vez; si ya está arrancado, detén `server` como arriba):

```sh
docker volume create galmadesk_registry
docker run --rm -v galmadesk_registry:/data -v "$PWD":/copia node:24-slim \
  sh -c "tar xzf /copia/registro-galmadesk.tgz -C /data && chown -R node:node /data"
docker compose up -d
```

Guarda también tu archivo `.env`. Si pierdes `TURN_SECRET` no pasa nada grave: genera otro y
reinicia.

### Actualizar

1. Sustituye la carpeta del proyecto por la versión nueva, **conservando tu archivo `docker/.env`**.
2. Desde la carpeta `docker`:

   ```sh
   docker compose pull caddy coturn
   docker compose up -d --build
   ```

El registro está en su volumen y no se toca. Los equipos conectados se desconectan unos segundos y
vuelven a conectarse solos. Las sesiones que estén en curso no se cortan: no pasan por el servidor de
señalización (salvo las retransmitidas, si se reinicia coturn).

### Parar y quitar

```sh
docker compose down        # para y quita los contenedores; conserva el registro y el certificado
docker compose down -v     # ¡además borra el registro y el certificado!
```

---

## 8. Otras formas de instalarlo

### Si ya tienes nginx en esa máquina

Usa el otro archivo de Compose, que no incluye Caddy y deja el servidor escuchando solo en
`127.0.0.1:42562`:

```sh
docker compose -f docker-compose.nginx.yml up -d --build
```

y añade a tu nginx la configuración de ejemplo `docker/nginx/galmadesk.conf` (cambia el dominio y
las rutas del certificado, que en este caso gestionas tú, por ejemplo con certbot). Lo importante de
ese archivo, si lo adaptas:

- que pase las cabeceras `Upgrade` y `Connection` (es una conexión WebSocket);
- que el tiempo de espera de lectura sea largo (`proxy_read_timeout`): nginx corta por defecto a los
  60 segundos de silencio;
- que **sobrescriba** `X-Forwarded-For` con la dirección real del cliente. El servidor confía en esa
  cabecera para aplicar los límites por dirección.

### Sin Docker

Hace falta Node.js 22.13 o posterior. En la carpeta del proyecto:

```sh
npm ci
npm run build:server
node dist-server/galmadesk-server.mjs --help
```

El resultado es un único archivo, `dist-server/galmadesk-server.mjs`, que puedes copiar a donde
quieras: no necesita nada más que Node.js. Un arranque típico detrás de un proxy con TLS:

```sh
GALMADESK_TURN_SECRET=la-clave-compartida-con-coturn \
node dist-server/galmadesk-server.mjs \
  --host 127.0.0.1 \
  --public-name galmadesk.example.com \
  --trusted-proxy-hops 1 \
  --data-dir /var/lib/galmadesk \
  --stun stun:galmadesk.example.com:3478 \
  --turn "turn:galmadesk.example.com:3478?transport=udp"
```

Sin `--public-name` el servidor arranca, pero avisa en el registro: acepta como nombre propio el que
traiga cada conexión, lo cual está bien en una red local y no en un servidor expuesto a Internet
(lee el recuadro del paso 4).

Para que arranque con el sistema, créale un servicio (por ejemplo con systemd) que ejecute esa orden
con un usuario sin privilegios. El servidor se cierra ordenadamente al recibir la señal de parada.

### Opciones principales

Cada opción puede darse como parámetro o como variable de entorno. La lista completa, con los
límites configurables, sale con `--help`.

| Parámetro | Variable de entorno | Por defecto | Para qué |
|---|---|---|---|
| `--host` | `GALMADESK_HOST` | `0.0.0.0` | Dirección en la que escucha |
| `--port` | `GALMADESK_PORT` | `42562` | Puerto |
| `--public-name` | `GALMADESK_PUBLIC_NAMES` | (ninguno) | Nombre con el que los equipos llegan al servidor; se puede repetir |
| `--trusted-proxy-hops` | `GALMADESK_TRUSTED_PROXY_HOPS` | `0` | Cuántos proxies tuyos hay delante (Caddy o nginx = 1) |
| `--data-dir` | `GALMADESK_DATA_DIR` | `./data` | Carpeta del registro |
| `--registry` | `GALMADESK_REGISTRY` | (en la carpeta de datos) | Archivo del registro, si quieres otra ruta |
| `--registry-backend` | `GALMADESK_REGISTRY_BACKEND` | `auto` | `sqlite`, `json` o `auto` |
| `--stun` | `GALMADESK_STUN_URLS` | (ninguno) | Servidores STUN que se entregan a los equipos |
| `--turn` | `GALMADESK_TURN_URLS` | (ninguno) | Servidores TURN que se entregan a los equipos |
| `--turn-secret` | `GALMADESK_TURN_SECRET` | (ninguno) | Clave compartida con coturn |
| `--turn-secret-file` | `GALMADESK_TURN_SECRET_FILE` | (ninguno) | Lo mismo, leída de un archivo |
| `--turn-ttl` | `GALMADESK_TURN_TTL_SEC` | `3600` | Validez de las credenciales TURN, en segundos |
| `--log-level` | `GALMADESK_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` o `silent` |

El servidor no usa ningún servidor STUN o TURN de terceros por su cuenta: solo entrega los que tú
escribas.

### Sin dominio (solo con la dirección IP)

Es posible, pero sin TLS: la dirección sería `ws://203.0.113.10:42562/ws`, el servidor se arranca con
`--public-name 203.0.113.10:42562` y hay que abrir el puerto 42562. La sesión sigue cifrada de
extremo a extremo, pero la parte de «encontrarse» viaja sin cifrar y cualquiera en el camino podría
verla o estorbarla. Para un servidor en Internet, usa un dominio.

---

## 9. Problemas frecuentes

**«No se ha podido conectar» al probar la conexión desde GalmaDesk.**
Comprueba, por orden: que `curl https://galmadesk.example.com/health` responde; que la URL de la
aplicación es exactamente `wss://galmadesk.example.com/ws` (con `/ws` al final); que el puerto 443
está abierto también en el cortafuegos del proveedor.

**El equipo se conecta y se desconecta enseguida, o no llega a ponerse «en línea».**
Casi siempre es el nombre del servidor: el que escriben los equipos en la URL tiene que ser el mismo
que `GALMADESK_DOMAIN`. Mira `docker compose logs server`: verás líneas
`"msg":"registration refused","code":"bad-server-name"`. Si accedes por un nombre distinto del
configurado (otro dominio, la IP), corrígelo en la aplicación o en `.env`.

**Caddy no consigue el certificado.**
El dominio no apunta todavía a la máquina, o los puertos 80/443 no llegan desde Internet (cortafuegos
del proveedor, u otro programa ocupando esos puertos). `docker compose logs caddy` da el motivo.
No reinicies en bucle: las autoridades de certificación limitan los intentos fallidos.

**Los equipos se ven «en línea» pero la conexión no se establece o se queda en «Conectando».**
Suele ser coturn. Comprueba que están abiertos el 3478 (UDP y TCP) y el rango 49160–49359 (UDP), y
mira `docker compose logs coturn`.
Si tu proveedor da a la máquina una **dirección privada** y la pública está «por delante» (ocurre en
varias nubes: `ip addr` muestra `10.x.x.x` o `172.x.x.x` en vez de tu IP pública), coturn necesita
saberlo: abre `docker/coturn/turnserver.conf`, quita el `#` de la línea `external-ip=` y escribe
`IP-pública/IP-privada`. Si además dos equipos que usan retransmisión a la vez no consiguen
conectarse entre sí, añade en ese archivo `allowed-peer-ip=` con la dirección privada, como indica el
comentario. Después: `docker compose restart coturn`.

**En los registros todos los equipos aparecen con la misma dirección (`172.x.x.x`).**
Docker no está pasando la dirección real de los clientes (ocurre con Docker «rootless» y con algunas
configuraciones de red). El servidor funciona, pero los límites por dirección se aplican a todos los
equipos juntos: con muchos equipos verás rechazos (`429`). Usa Docker en modo normal o la variante
con nginx del apartado 8.

**Un equipo recibe «demasiados intentos» o el servidor rechaza conexiones.**
El servidor limita, por dirección IP, el número de conexiones simultáneas (20), de equipos nuevos por
hora (10) y de solicitudes de conexión por equipo (10 por minuto). Si muchos equipos salen a
Internet por la misma IP (una oficina grande), sube los límites: `--help` los enumera todos; en
Docker se añaden como variables en la sección `environment` del servicio `server`, por ejemplo
`GALMADESK_MAX_CONNECTIONS_PER_IP: "100"`.

**Una página web no puede conectarse al servidor.**
Es intencionado: el servidor rechaza cualquier conexión que venga de un navegador (código 403). Solo
la aplicación GalmaDesk puede hablar con él.

**Quiero ver qué está pasando.**
`docker compose logs -f server` muestra los registros en directo. Con
`GALMADESK_LOG_LEVEL=debug` en `.env` (y `docker compose up -d`) aparece una línea por cada registro
y por cada mensaje reenviado: IDs, tipo y tamaño, nunca el contenido.

---

## 10. Qué se ha probado de esta guía

Para que sepas cuánto fiarte de cada parte:

- **Probado con Docker en un entorno de laboratorio**: la construcción de la imagen; el arranque de
  los tres servicios con el archivo Compose; la comprobación de salud; el registro de dos equipos y
  el paso de mensajes entre ellos a través de Caddy con TLS (con un certificado interno de Caddy,
  dominio `localhost`); que coturn acepta las credenciales temporales que entrega el servidor y
  rechaza las incorrectas y las caducadas; la variante con nginx; el apagado ordenado, que el
  registro se conserva al reiniciar, y las órdenes de copia y restauración del registro (el equipo
  conservó su ID).
- **No probado**: la obtención de un certificado público real para un dominio (necesita un dominio y
  puertos abiertos a Internet), una sesión completa retransmitida por coturn entre dos redes
  distintas, y las órdenes de cortafuegos en un VPS real. Si algo de eso no
  se comporta como dice la guía, el apartado 9 es el primer sitio donde mirar.
