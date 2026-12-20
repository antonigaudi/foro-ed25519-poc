# Foro: POC con autenticación Ed25519 sin contraseñas

Prueba de concepto de un foro web minimalista, con backend en **Python + SQLite** y una SPA en JavaScript sin dependencias.

La parte interesante es la **autenticación con claves asimétricas (Ed25519)**:

- El navegador genera el par de claves; la clave privada **nunca sale del cliente**.
- El servidor solo guarda la **clave pública** de cada usuario. No hay contraseñas.
- Para el registro y el inicio de sesión, el servidor emite un **reto aleatorio de un solo uso** (caduca en 120 s). El cliente lo firma y el servidor verifica la firma.
- Lo que se firma lleva separación de dominio (`foro-auth-v1`) e incluye el propósito, el host, el usuario y el nonce.

## Características

- Categorías, hilos, respuestas, paginación, búsqueda, últimos mensajes y perfiles de usuario.
- Sesiones con cookie `HttpOnly` y `SameSite=Lax` (14 días).
- Comprobación de `Origin` en las peticiones que modifican estado.
- CSP estricta (`script-src 'self'`), `X-Content-Type-Options: nosniff` y `Referrer-Policy`.
- Transacciones SQLite por petición y consultas parametrizadas.

## Capturas

> Datos de demostración: los usuarios y los mensajes son ficticios.

**Portada con los subforos**

![Portada](docs/capturas/inicio.png)

**Registro sin contraseña: el navegador genera el par de claves Ed25519**

![Registro](docs/capturas/registro.png)

**Un hilo con respuestas**

![Hilo](docs/capturas/hilo.png)

| Subforo | Nuevo hilo |
|---|---|
| ![Subforo](docs/capturas/subforo.png) | ![Nuevo hilo](docs/capturas/nuevo-hilo.png) |

| Perfil de usuario | Últimos mensajes |
|---|---|
| ![Perfil](docs/capturas/perfil.png) | ![Últimos mensajes](docs/capturas/ultimos.png) |

## Requisitos

- Python 3.10 o superior
- `cryptography`

## Uso

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python3 server.py          # puerto 8000 por defecto
python3 server.py 9000     # o el puerto que quieras
```

Abre <http://localhost:8000>. La base de datos `foro.db` se crea sola en el primer arranque, con las categorías iniciales.

## Estructura

```
server.py          Servidor HTTP, API REST y esquema SQLite
static/index.html  SPA
static/app.js      Lógica del cliente (claves Ed25519, firma de retos, vistas)
static/style.css   Estilos
docs/capturas/     Capturas de pantalla
```

## API

| Método | Ruta | Descripción |
|--------|------|-------------|
| GET    | `/api/me` | Usuario actual |
| POST   | `/api/challenge` | Obtener un reto para firmar |
| POST   | `/api/register` | Registro (clave pública y firma) |
| POST   | `/api/login` | Inicio de sesión (firma del reto) |
| POST   | `/api/logout` | Cerrar sesión |
| GET    | `/api/categories` | Listado de categorías |
| GET    | `/api/categories/:id` | Hilos de una categoría |
| POST   | `/api/threads` | Crear hilo |
| GET    | `/api/threads/:id` | Ver hilo |
| POST   | `/api/threads/:id/posts` | Responder |
| DELETE | `/api/posts/:id` | Borrar un mensaje propio (si es el primero, borra el hilo) |
| GET    | `/api/search?q=` | Búsqueda |
| GET    | `/api/latest` | Últimos mensajes |
| GET    | `/api/users/:nombre` | Perfil de usuario |

## Aviso

Esto es una **prueba de concepto**. No está pensada para producción: no tiene TLS propio, ni límite de peticiones, ni recuperación de cuenta. Si se pierde la clave privada del navegador, se pierde el acceso a la cuenta.
