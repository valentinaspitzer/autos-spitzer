# Autos de la familia

App web para coordinar el uso de los tres autos de la familia (Sharon, Jaime y Goldi).

- Archivo único: `index.html` (sin build). Vercel la publica tal cual.
- Datos: Supabase (tablas `autos_*`), sincronización en tiempo real.
- Acceso: "Entrar con Google"; solo los mails cargados en `autos_members.email`. Cada uno edita o cancela sus reservas (o las que creó para otro).
- Vista previa con datos de ejemplo: agregar `?demo` a la URL.
