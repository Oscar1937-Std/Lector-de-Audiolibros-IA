# Lector en voz (v0.2) — app web instalable para Huawei Pura 80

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
