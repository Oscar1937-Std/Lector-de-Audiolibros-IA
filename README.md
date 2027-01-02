# Lector en voz (v0.4) — app web instalable para Huawei Pura 80

## Qué hace
- Biblioteca local de PDF y EPUB (se guardan sólo en el teléfono, dentro del navegador).
- Lee en voz alta con las voces de texto a voz del teléfono; elige la voz por idioma en ⚙ Ajustes.
- Guarda dónde te quedaste (frase exacta) y lo retoma al abrir el libro.
- Controles: capítulo ⏮/⏭, párrafo «/», frase ‹/›, barra para saltar a cualquier punto, índice de capítulos (☰), tocar cualquier párrafo para leer desde ahí, velocidad con botones − / +, pausa programada (⏲ Pausa: 5–90 min, minutos a elegir o al terminar el capítulo).
- Subraya la frase que se está leyendo y, si el motor de voz lo informa, también la palabra exacta.
- Reglas de lectura editables: por defecto los bloques de código se cambian por «Ver fragmento de código en libro» (dicho con voz en español), las tablas por «Ver tabla en libro», se omiten encabezados/números de página del PDF y el índice alfabético del EPUB.

## Cómo detecta el código
- EPUB: etiquetas `<pre>` (en tus libros de O'Reilly: `<pre data-type="programlisting">`).
- PDF: líneas escritas con letra monoespaciada (Courier, Ubuntu Mono, Consolas…). Un PDF escaneado (imagen) no tiene texto y no sirve.

## Instalar en el teléfono
La app necesita estar en una dirección https. Una vez publicada: ábrela en el navegador del Pura 80 → menú → «Añadir a pantalla de inicio». Después funciona sin internet.

## Archivos
index.html, app.js, parsers.js, style.css, sw.js, manifest.json, iconos y lib/ (pdf.js y JSZip, licencias incluidas).

## Voz IA (nuevo en v0.3)
En ⚙ Ajustes → Motor de voz → «Voz IA (Piper)». La voz la genera el propio teléfono, así que:
- la velocidad (0,5× a 3×) funciona siempre y se aplica al instante;
- se reproduce como audio normal, con controles en la pantalla de bloqueo, y sigue al apagar la pantalla o cambiar de app;
- la primera vez descarga la voz (≈60 MB cada una, desde Hugging Face). Después funciona sin internet.

Para que Huawei no la corte en segundo plano: Ajustes del teléfono → Batería → Inicio de aplicaciones → tu navegador (Brave) → «Gestionar manualmente» y activa las tres opciones. Instalar la app en la pantalla de inicio también ayuda.

## Poner una voz mejor en el sistema del teléfono (opcional)
EMUI no trae Google, pero puedes instalar un motor de voz libre:
1. Instala F-Droid desde https://f-droid.org (permite instalar apps de fuentes desconocidas cuando lo pida).
2. En F-Droid busca **SherpaTTS** (voces Piper) e instálala. Ábrela y descarga una voz en inglés y otra en español.
3. Ajustes del teléfono → busca «texto a voz» → Motor preferido → SherpaTTS.
Esto mejora las voces del sistema en todas tus apps. Dentro del lector, la Voz IA sigue siendo la opción recomendada.

## Licencias de terceros
pdf.js (Apache 2.0), JSZip (MIT), ONNX Runtime Web (MIT), piper-wasm (MIT) con datos de espeak-ng (GPL-3.0), voces Piper (cada una con su licencia en Hugging Face).

## Novedades v0.4
- Voz IA más rápida: usa varios núcleos del procesador (la app se recarga sola una vez para activarlo) y deja el siguiente audio precargado para que no haya silencios entre frases. En ⚙ Ajustes → Diagnóstico verás cuántas veces más rápido que el tiempo real genera tu teléfono.
- Voz del sistema (p. ej. SherpaTTS): ahora se dejan unas 30 frases en la cola del motor de voz del teléfono, para que siga hablando aunque el navegador se congele con la pantalla apagada.

## App Android (APK)
La versión APK usa el motor de voz del teléfono (por ejemplo SherpaTTS) desde un servicio con notificación, así que sigue leyendo con la pantalla apagada o fuera de la app.
1. En el teléfono abre https://github.com/Oscar1937-Std/Lector-de-Audiolibros-IA/releases/latest/download/lector-en-voz.apk
2. Abre el archivo descargado y permite «instalar apps desconocidas» para Brave cuando lo pida.
3. Abre «Lector en voz», acepta las notificaciones y añade tus libros (la biblioteca de la app web no se comparte con la APK).
4. En ⚙ Ajustes: Motor de voz del teléfono → SherpaTTS, elige las voces y toca «Permitir uso en segundo plano».
5. Huawei: Ajustes → Batería → Inicio de aplicaciones → Lector en voz → Gestionar manualmente (activa las 3 opciones).
Las actualizaciones se instalan encima, sin perder la biblioteca.

## Abrir libros desde WhatsApp (v0.11, sólo la app Android)
Toca un PDF o EPUB en WhatsApp (o en Archivos, correo…) y elige «Lector personalizado» en «Abrir con»: se añade a la biblioteca en «Sin empezar», sin abrirse. Si ya lo tenías, no se duplica. También sirve «Compartir», con uno o varios libros.

Si el teléfono abre siempre otra app: Ajustes → Aplicaciones → esa app → Abrir de forma predeterminada → Borrar.

## Ver en la computadora (v0.10, sólo la app Android)
Escuchas el EPUB en el teléfono y la computadora muestra el PDF del mismo libro con la frase y la palabra que suenan resaltadas.
1. Teléfono y computadora en la misma red WiFi. En el lector toca 🖥 y activa «Enviar la lectura a la computadora».
2. En el navegador de la computadora abre la dirección que aparece (p. ej. `http://192.168.1.50:8765`) y escribe el código.
3. Elige el PDF del libro. Queda guardado en ese navegador y la próxima vez se abre solo.

- La palabra exacta depende de que el motor de voz informe por dónde va (`onRangeStart`). Si no lo hace (SherpaTTS), se resalta el párrafo. Con la Voz IA la palabra es aproximada.
- El PDF necesita texto (no escaneado) y ser de la misma edición que el EPUB.
- Todo va por la red local, sin cifrar y sin servidores externos; el teléfono sólo envía el texto que se está leyendo, y sólo con el código.
- Si no conecta: algunas redes de invitados, de oficina o VPN impiden que los equipos se vean entre sí.
- El texto del PDF se puede seleccionar y copiar; el código conserva líneas y sangrías, y se quitan los números de línea del margen.

Archivos: `LinkServer.java` (servidor local), `Link.java` (encendido y WiFi), `pc.html` / `pc.js` (página) y `pc-align.js` (ubica el texto del EPUB en el PDF) y `pc-copy.js` (texto copiado).
