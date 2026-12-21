import { assert, describe, it } from '@effect/vitest'
import { runAction } from '../src/lang/actions.ts'
import { Coerce } from '../src/lang/coerce.ts'
import { evaluateProgram } from '../src/lang/evaluate.ts'
import { maxProgramLength, parseProgram } from '../src/lang/parse.ts'
import { type ActionValue, type ComponentValue, emptyScope, type Program, type ProgramState, type Value } from '../src/lang/types.ts'

const { isAction, isBinding, isComponent, isRecord, list } = Coerce

/**
 * The sample programs of `rune-betterui` `notreui/test/programs/*.txt` (MIT, v0.7.3), copied so the tests run
 * without the upstream checkout. A program written in its `<!--notreui … -->` transport keeps only the program.
 */
const upstreamPrograms = {
  '01-layout':
    'root = Card("Layout", "Todo junto", "cube", "Nuevo", [sec, cols, grid, tabs, acc, dis])\nsec = Section("Sección", [Text("Hola"), Divider(), Spacer()])\ncols = Columns([Text("A"), Text("B"), Text("C")])\ngrid = Grid([Badge("1"), Badge("2", "success"), Badge("3", "danger"), Badge("4", "warning")], 2)\ntabs = Tabs(["Uno", "Dos"], [Text("Primera"), Text("Segunda")], $tab)\n$tab = 0\nacc = Accordion([Panel("Panel", Text("Dentro"), "sub")])\ndis = Disclosure("Más", Text("Oculto"))',
  '02-content':
    'root = Card("Contenido", [t, md, code, q, n, st, tags, kv, list, tl, steps, av, img, gal, link])\nt = Text("Título", "title")\nmd = Markdown("**negrita** y _cursiva_")\ncode = Code("const x = 1", "ts")\nq = Quote("Una cita", "Ana")\nn = Notice("Aviso", "Cuidado con esto", "warning")\nst = Status("Desplegando", "working")\ntags = Tags(["a", "b"], "info")\nkv = KeyValue([["Owner", "Ana"], ["Estado", "En revisión", "warning"]])\nlist = List("Lista", [Item("Uno", "sub", "1", "rocket", reply("uno")), Item("Dos")])\ntl = Timeline([Event("Inicio", "09:00", "detalle", "success"), Event("Fin", "10:00")])\nsteps = Steps(["Plan", "Build", "Ship"], 1)\nav = Avatar("Ana Ruiz", "Diseño")\nimg = Image("https://example.com/a.png", "Foto")\ngal = Gallery(["https://example.com/a.png", "https://example.com/b.png"], 2)\nlink = Link("Docs", "https://example.com")',
  '03-data':
    'root = Card("Datos", [m, p, r, g, lc, ac, bc, dc, bl, sb, sp, tb])\nm = Metrics([Metric("Ingresos", money(48210), "+12.4%", [31, 34, 38, 44, 48]), Metric("Pedidos", 1284, "-5%")])\np = Progress("Avance", 64, "64 de 100", "success")\nr = Ring("Cuota", 40)\ng = Gauge("CPU", 72)\nlc = LineChart("Línea", ["L", "M", "X"], [Series("A", [1, 3, 2]), Series("B", [2, 1, 4])])\nac = AreaChart([["L", 3], ["M", 5], ["X", 4]])\nbc = BarChart("Barras", [["L", 52], ["M", 61], ["X", 81]], {highlight: "X"})\ndc = DonutChart("Donut", [["Nuevos", 512], ["Recurrentes", 772]], "1.284")\nbl = BarList("Ranking", [["Audio", 18200], ["Hogar", 12400]])\nsb = ShareBar([["A", 3], ["B", 1]])\nsp = Sparkline([1, 4, 2, 6])\ntb = Table(["Mes", "Ventas", "Estado"], [["Ene", 1200, Badge("ok", "success")], ["Feb", 980, Badge("baja", "danger")]])',
  '04-forms':
    'root = Card("Formulario", [f, ch, sg, act])\n$name = ""\n$plan = "Pro"\n$notify = true\n$size = "M"\n$n = 2\n$day = "Lun"\n$flags = [true, false]\nf = Form("Alta", [Input("Nombre", $name, "Tu nombre"), TextArea("Notas", $notes, "…"), Select("Plan", ["Free", "Pro"], $plan), Segmented("Talla", ["S", "M", "L"], $size), Radio("Día", ["Lun", "Mar"], $day), Toggle("Avisos", $notify, "por email"), Checkbox("Acepto", $ok), Stepper("Personas", $n, 1, 8), Checklist("Tareas", ["A", "B"], $flags), Actions([Submit("Enviar", reply("Alta: " + $name + " " + $plan + " " + $n))])])\nch = Choice("Elige", [Option("Canary", "5% primero", "flask"), "Rolling"])\nsg = Suggestions(["¿Y ahora?", "Otra vez"])\nact = Actions([Button("Guardar", set($n, $n + 1), "primary"), Button("Toggle", toggle($notify), "ghost"), Button("Reset", reset(), "danger"), Button("Copiar", copy("hola"))])',
  'live-01':
    'root = Card("MacBook Air M4 vs Pro M4", "Programar + vídeo ligero · precios de lanzamiento en EE. UU.", "chart", [verdict, t, bench, src])\nverdict = Notice("Elige el Air M4 bien configurado", "Mismo chip en ráfaga: pagas pantalla, puertos y refrigeración, no velocidad al programar", "success")\nt = Table(["", "Air M4 13\\"", "Pro 14\\" M4 base"], [["Chip", "M4 10 CPU / 8-10 GPU", "M4 10 CPU / 10 GPU"], ["Sostenido", "Sin ventilador, -15 a -25% al calentarse", "Ventilador, mantiene el ritmo"], ["Pantalla", "13,6\\" 500 nits, 60 Hz", "14,2\\" XDR 1000/1600 nits, 120 Hz"], ["Peso/batería", "1,24 kg · hasta 18 h", "1,55 kg · hasta 24 h vídeo"], ["Puertos/precio", "2× TB4 · desde 999 $", "3× TB4 + HDMI + SD · desde 1599 $"]])\nbench = BarList("Geekbench 6 multicore en ráfaga", [["Pro M4", 15114], ["Air M4", 14889]])\nsrc = Sources([["Specs Air M4 en Apple", "https://support.apple.com/en-us/122209"], ["Specs Pro M4 en Apple", "https://support.apple.com/en-us/121552"], ["Comparativa 2026", "https://www.cloudspress.com/macbook-air-m4-vs-macbook-pro-m4-full-comparison-and-2026-buying-advice/"]])',
  'live-02':
    'root = Card("Ciudades más pobladas de España", "Padrón INE a 01/01/2025", "globe", [ranking, src])\nranking = BarList("Habitantes", [["1. Madrid", 3506730], ["2. Barcelona", 1731649], ["3. Valencia", 840792], ["4. Zaragoza", 693091], ["5. Sevilla", 689423]])\nsrc = Sources([["INE - Revisión del Padrón Municipal", "https://www.ine.es/dyngs/INEbase/es/operacion.htm?c=Estadistica_C&cid=1254736177011&menu=resultados&idp=1254734710990"], ["Ranking INE 01/01/2025", "https://www.enterat.com/actualidad/ciudades-mas-pobladas-espana.php"]])',
  'showcase-1-tendencia':
    'root = Card("Alquiler en Madrid", "Ene-Dic 2026, euros/mes (ejemplo)", "chart", [m, g])\nm = Metrics([Metric("Ahora", money(1720, "€"), "+6.8%"), Metric("Hace un año", money(1610, "€")), Metric("Máximo", money(1725, "€"), "+7.1%")])\ng = AreaChart("Precio medio", ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"], [Series("Madrid", [1610, 1628, 1652, 1674, 1692, 1706, 1712, 1698, 1716, 1725, 1718, 1720])])',
  'showcase-10-correlacion':
    'root = Card("Precio vs nota", "12 portátiles (ejemplo)", "chart", [dispersion, nota])\ndispersion = ScatterChart("Precio (€) vs puntuación", [Series("Portátiles", [[399, 7.2], [529, 8.1], [649, 8.4], [749, 7.8], [899, 8.6], [999, 8.2], [1199, 8.8], [1399, 8.4], [1599, 9.0], [1899, 8.5], [2199, 9.1], [2499, 8.7]])])\nnota = Notice("Punto dulce: 800-1.200 €", "Desde ahí, pagar el doble apenas sube la nota", "info")',
  'showcase-11-actividad':
    'root = Card("Actividad semanal", "Mensajes por día y hora (ejemplo)", "chat", [punta, mapa])\npunta = Metrics([Metric("Hora punta", "12–14h"), Metric("Día punta", "Miércoles"), Metric("Pico", "38 mensajes")])\nmapa = Heatmap("Mensajes por franja", ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"], ["9–11h", "12–14h", "15–17h", "18–20h", "21–23h"], [[12, 28, 19, 14, 22], [14, 32, 21, 15, 24], [15, 38, 24, 16, 26], [13, 30, 20, 14, 23], [16, 27, 18, 20, 29], [4, 9, 14, 18, 25], [3, 7, 11, 12, 15]])',
  'showcase-12-tiempo':
    'root = Card("Valencia · fin de semana", "Sábado y domingo (ejemplo)", "globe", [tiempo, detalle])\ntiempo = Weather("Valencia", 24, "Soleado", [["Sáb", 25, 17, "sol"], ["Dom", 23, 16, "nublado"]])\ndetalle = KeyValue([["Lluvia", "Sin lluvia"], ["Viento", "Flojo · 12 km/h"], ["Sensación", "Agradable"]])',
  'showcase-13-producto':
    'root = Card("Auriculares con ANC", "Menos de 300 € (ejemplo)", [productos])\nproductos = Section("Recomendados", [p1, p2, p3])\np1 = ProductCard("Aurora ANC Pro", "https://example.com/aurora-anc-pro.png", "279 €", [4.8, 1243], Button("Elegir Aurora", reply("Elijo los Aurora ANC Pro de 279 € (ejemplo)")))\np2 = ProductCard("SonaQuiet 5", "https://example.com/sonaquiet-5.png", "249 €", [4.6, 862], Button("Elegir SonaQuiet", reply("Elijo los SonaQuiet 5 de 249 € (ejemplo)")))\np3 = ProductCard("NordSound Max", "https://example.com/nordsound-max.png", "199 €", [4.4, 517], Button("Elegir NordSound", reply("Elijo los NordSound Max de 199 € (ejemplo)")))',
  'showcase-14-reserva':
    'root = Card("Mesa para cenar", "Viernes (ejemplo)", [form], {card: true})\n$comensales = 2\n$hora = "20:00"\n$nombre = ""\nform = Form([Stepper("Comensales", $comensales, 1, 8), Segmented("Hora", ["19:30", "20:00", "21:30"], $hora), Input("Nombre", $nombre, "Tu nombre", {required: true}), Actions([Submit("Reservar mesa", reply("Reserva para el viernes: nombre=" + $nombre + "; comensales=" + $comensales + "; hora=" + $hora))])])',
  'showcase-15-tareas':
    'root = Card("Lanzamiento", "Tareas por estado (ejemplo)", "rocket", [tablero])\n$board = [["Por hacer", ["Revisar precios", "Grabar demo", "Enviar nota a prensa"]], ["En curso", ["Landing de lanzamiento", "Notas de versión"]], ["Hecho", ["Elegir plantilla", "Reservar dominio"]]]\ntablero = Kanban([["Por hacer", ["Revisar precios", "Grabar demo", "Enviar nota a prensa"]], ["En curso", ["Landing de lanzamiento", "Notas de versión"]], ["Hecho", ["Elegir plantilla", "Reservar dominio"]]], $board)',
  'showcase-16-cambios':
    'root = Card("config.json", "Cambios de configuración (ejemplo)", "settings", [diff, resumen])\ndiff = DiffCard("config.json", "{\\n  \\"timeout\\": 10,\\n  \\"cache\\": false,\\n  \\"theme\\": \\"light\\"\\n}", "{\\n  \\"timeout\\": 30,\\n  \\"cache\\": true,\\n  \\"theme\\": \\"dark\\",\\n  \\"notifications\\": true\\n}")\nresumen = KeyValue([["Timeout", "10 s → 30 s"], ["Caché", "false → true"], ["Tema", "Claro → oscuro"], ["Notificaciones", "Nuevas: activadas"]])',
  'showcase-2-ranking':
    'root = Card("Lenguajes más usados", "Uso declarado por desarrolladores (ejemplo)", "code", [ranking, nota, sug])\nranking = BarList("% que lo usa", [["Python", 31], ["JavaScript", 29], ["TypeScript", 27], ["Java", 23], ["C#", 17], ["Rust", 12]])\nnota = Notice("No hay un único ganador", "La brecha entre los tres primeros es de solo 4 puntos", "info")\nsug = Suggestions(["Compara Python y Rust para datos", "¿Qué lenguaje aprender según mi proyecto?"])',
  'showcase-3-reparto':
    'root = Card("Reparto del sueldo", "Datos del mes (ejemplo)", "chart", [reparto, resumen])\nreparto = DonutChart("Gasto por categoría", [["Vivienda", 800], ["Comida", 400], ["Ahorro", 400], ["Ocio", 240], ["Transporte", 160]], "2.000 €")\nresumen = KeyValue([["Sueldo neto", "2.000 €"], ["Ahorro", "400 € · 20 %"], ["Vivienda + comida", "1.200 € · 60 %"], ["Ocio + transporte", "400 € · 20 %"]])',
  'showcase-4-comparativa':
    'root = Card("iPhone 17 vs Pixel 10", "Fotos: noche, zoom e IA (ejemplo)", "photo", [veredicto, tabla])\nveredicto = Notice("Para fotos, el Pixel 10", "Mejor en noche, zoom e IA; quédate con el iPhone si prima el vídeo", "success")\ntabla = Table(["Aspecto", "iPhone 17", "Pixel 10"], [["Modo noche", "Muy bueno", "Excelente"], ["Retratos", "Natural y fiel", "Muy definido"], ["Zoom", "2x por recorte", "5x óptico"], ["Vídeo", "Referencia en 4K", "Bueno, un paso atrás"], ["Edición IA", "Clean Up útil", "Magic Editor"]])',
  'showcase-5-proceso':
    'root = Card("Renovar pasaporte", "España · plazos (ejemplo)", "file", [pasos, datos, aviso])\npasos = Timeline([Event("Pedir cita previa", "Día 0", "Web o teléfono 060", "info"), Event("Preparar documentos", "Antes de la cita", "DNI y pasaporte anterior"), Event("Ir a la oficina", "Día de la cita", "Foto y huellas allí"), Event("Recoger pasaporte", "Mismo día", "Revisa tus datos nuevos", "success")])\ndatos = KeyValue([["Dónde", "Oficina de expedición"], ["Tasa", "30 € · modelo 790"], ["Validez", "10 años · adultos"]])\naviso = Notice("Documento caducado", "Renueva igual con tu DNI", "warning")',
  'showcase-6-estado':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos])\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'showcase-7-decision':
    'root = Card("Aprender a cocinar", "Elige tu ruta (ejemplo)", "rocket", [pick])\npick = Choice([Option("Básicos diarios", "15 min al día · 3 platos base", "checklist"), Option("Recetas guiadas", "30 min · plato completo guiado", "photo"), Option("Plan semanal", "Domingo · menú para la semana", "refresh")])',
  'showcase-8-investigacion':
    'root = Card("Ayuno intermitente", "Evidencia resumida (ejemplo)", "flask", [verdict, facts, src])\nverdict = Notice("Puede ayudar; no es superior", "Si el 16:8 te permite un déficit sostenible, perderás parecido a una dieta continua", "info")\nfacts = KeyValue([["Pérdida 8-12 sem.", "-3 a -5 kg"], ["Frente a dieta continua", "Similar"], ["Ventaja real", "Comer menos sin contar"], ["Riesgo típico", "Hambre semanas 1-2", "warning"]])\nsrc = Sources([["NEJM: ayuno intermitente 2020", "https://www.nejm.org/doi/full/10.1056/NEJMra1905136"], ["PMC: ayuno, salud y enfermedad", "https://pmc.ncbi.nlm.nih.gov/articles/PMC6373155/"]])',
  'showcase-9-embudo':
    'root = Card("Embudo de compra", "Últimos 30 días (ejemplo)", "chart", [embudo, nota])\nembudo = FunnelChart("Visita a compra", [["Visita", 5000], ["Carrito", 2800], ["Pago", 950], ["Compra", 700]])\nnota = Notice("Mayor abandono: carrito a pago", "Solo el 34% llega a pagar; revisa envío y registro", "warning")',
  'style-bauhaus':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "bauhaus"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'style-desert-sand':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "desert-sand"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'style-high-contrast':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "high-contrast"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'style-mono-ink':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "mono-ink"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'style-nordic-frost':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "nordic-frost"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'style-ocean-deep':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "ocean-deep"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'style-paper-sepia':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "paper-sepia"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'style-rose-quartz':
    'root = Card("Mis 4 proyectos", "4 proyectos (ejemplo)", "checklist", [resumen, proyectos], {theme: "rose-quartz"})\nresumen = Metrics([Metric("Avance medio", "69%"), Metric("Completados", "1 de 4"), Metric("Bloqueados", "1")])\nproyectos = Section("Por proyecto", [filaWeb, filaApp, filaCRM, filaInforme])\nfilaWeb = Row([Progress("Web corporativa", 85, "12 de 14 tareas", "warning"), Badge("En revisión", "warning")])\nfilaApp = Row([Progress("App móvil", 60, "9 de 15 tareas", "info"), Badge("En curso", "info")])\nfilaCRM = Row([Progress("Migración CRM", 30, "3 de 10 tareas", "danger"), Badge("Bloqueado", "danger")])\nfilaInforme = Row([Progress("Informe anual", 100, "8 de 8 tareas", "success"), Badge("Completado", "success")])',
  'w1-booking-form':
    'root = Card("Friday booking", [form])\n$people = 4\n$time = "20:00"\nform = Form([Stepper("People", $people, 1, 12), Segmented("Time", ["19:30", "20:00", "20:30"], $time), Actions([Submit("Request booking", reply("Booking request for Friday: " + $people + " people at " + $time))])])',
  'w1-decision':
    'root = Card("Deployment strategy", "Choose one option", "rocket", [pick])\npick = Choice([Option("Canary", "5% first, watch errors for 15 min", "flask"), Option("Blue-green", "Instant rollback, 2x capacity", "refresh"), Option("Rolling", "One pod at a time", "cube")])',
  'w1-sales-drilldown':
    'root = Card("This week\'s sales", "Monday to Sunday", "chart", [m, g, s])\nm = Metrics([Metric("Sales", money(48210), "+12%"), Metric("Orders", 1284, "+5%")])\ng = BarChart("By day", [["Mon", 52], ["Tue", 61], ["Fri", 81], ["Sun", 74]])\ns = Suggestions(["Which category led on Friday?"])',
  'w2-1-viaje':
    '@destino = "Lisboa"\n@personas = 2\n@avisar = true\n@favoritos = ["Museo"]\n$extra = ""\nroot = Card("Viaje compartido", "El estado de sesión se comparte entre tarjetas", [resumen, f, act], {id: "w2-viaje"})\nresumen = Text("Destino: " + @destino + " · Personas: " + str(@personas) + " · Favoritos: " + join(@favoritos) + " · Extra: " + $extra)\nf = Form("Datos", [Input("Destino", @destino, "Ciudad"), Input("Extra", $extra, "Opcional"), Stepper("Personas", @personas, 1, 6)])\nact = Actions([Button("Añadir Museo", toggleIn(@favoritos, "Museo")), Button("Quitar Museo", remove(@favoritos, "Museo")), Button("Una más", set(@personas, @personas + 1)), Button("Alternar avisos", toggle(@avisar)), Button("Añadir Mirador", push(@favoritos, "Mirador")), Button("Seguir respondiendo", reply("Viaje a " + @destino + " con " + str(@personas) + " personas", "multi"))])',
  'w2-2-pago':
    '$ok = false\n$precio = num("1.240,50")\nroot = Card("Pago único", [m, act, ch], {id: "w2-pago"})\nm = Metrics([Metric("EU decimal", money(num("1.240,50"))), Metric("EU corto", money(num("12,5"))), Metric("US", money(num("1,240.50"))), Metric("Miles US", money(num("1,240")))])\nact = Actions([Button("Acepto", toggle($ok)), Button("Copiar precio", copy(str($precio))), Submit("Pagar una vez", reply("Pago confirmado: " + money($precio) + " ok=" + str($ok)))])\nch = Choice("¿Confirmas el pago?", ["Sí, pagar", "Mejor no"])',
  'w2-3-sesion':
    '@ciudad = "Madrid"\n@plan = "Pro"\n@okshare = true\n@tags = []\n$local = "base"\nroot = Card("Sesión compartida", [f, t, act])\nf = Form("Estado de sesión", [Input("Ciudad", @ciudad, "Ciudad"), Select("Plan", ["Free", "Pro", "Team"], @plan), Segmented("Plan visible", ["Free", "Pro", "Team"], @plan), Toggle("Avisos", @okshare, "para todas las tarjetas"), Checkbox("Compartido", @okshare)])\nt = Text("Ciudad: " + @ciudad + " · Plan: " + @plan + " · Tags: " + join(@tags, "+") + " · Local: " + $local + " · Avisos: " + str(@okshare))\nact = Actions([Button("Tag A", toggleIn(@tags, "A")), Button("Tag B", push(@tags, "B")), Button("Quitar A", remove(@tags, "A")), Button("Borrar ciudad", set(@ciudad, "")), Button("Reset ciudad", reset(@ciudad)), Button("Reset local", reset($local)), Button("Reset tarjeta", reset()), Button("Responder varias veces", reply("Nota: " + @ciudad + " (" + @plan + ")", "multi")), Button("Responder una vez", reply("Nota única: " + @ciudad))])',
  'w3-form-validation':
    'root = Card("Alta validada", [f])\n$name = ""\n$email = ""\n$web = ""\n$age = ""\n$key = ""\n$q = ""\n$time = "09:30"\n$notes = ""\n$plan = ""\n$n = 2\n$notify = true\n$ok = false\n$day = "Hoy"\n$flags = [true, false]\nf = Form("Registro", [Input("Nombre", $name, "Tu nombre", {required: true, minLen: 3}), Input("Correo", $email, "tu@correo.com", {required: true, type: "email"}), Input("Web", $web, "https://ejemplo.com", {type: "url"}), Input("Edad", $age, "18", {type: "number", min: 18, max: 99}), Input("Clave", $key, "••••••", {required: true, type: "password", minLen: 6}), Input("Buscar", $q, "Buscar…", {type: "search"}), Input("Hora", $time, "09:30", {type: "hhmm"}), TextArea("Notas", $notes, "Escribe…", {maxLen: 120}), Select("Plan", ["Free", "Pro"], $plan, {required: true}), Stepper("Personas", $n, 1, 8, 1, {required: true, min: 1, max: 8}), Toggle("Avisos", $notify, "por email"), Checkbox("Acepto las condiciones", $ok), Radio("Día", ["Hoy", "Mañana"], $day), Checklist("Tareas", ["A", "B"], $flags), Actions([Button("Borrar correo", reset($email), "ghost"), Submit("Enviar", reply("Registro: " + $name + " " + $email + " " + $plan + " " + $n))])])',
  'w3-multiselect-choice':
    'root = Card("Elige con calma", [ms, ch, act])\n$extras = []\n$sel = []\nms = MultiSelect("Extras", ["Wifi", "Desayuno", "Cuna"], $extras, {min: 1, max: 2})\nch = Choice("¿Qué te apetece?", [Option("Playa", "Arena y sol", "globe"), Option("Museo", "Arte y café", "flask"), "Montaña"], {multi: true})\nact = Actions([Button("Añadir Museo", toggleIn($sel, "Museo"), "ghost"), Button("Quitar Wifi", remove($extras, "Wifi"), "ghost"), Submit("Enviar extras", reply("Extras: " + join($extras, " + ")))])',
  'w3-wizard':
    'root = Card("Reserva", [wz])\n$paso = 0\n$name = ""\n$email = ""\n$day = "Hoy"\n$n = 2\n$zone = "Centro"\n$ok = false\nwz = Wizard("Reserva en tres pasos", [Step("Tus datos", [Input("Nombre", $name, "Tu nombre", {required: true, minLen: 2}), Input("Correo", $email, "tu@correo.com", {required: true, type: "email"})]), Step("Detalles", [Radio("Día", ["Hoy", "Mañana"], $day), Stepper("Personas", $n, 1, 8, 1, {required: true, min: 1, max: 8}), Select("Zona", ["Centro", "Playa"], $zone, {required: true})]), Step("Confirmar", [Checkbox("Acepto las condiciones", $ok), Text("Revisa todo y pulsa Enviar.")])], $paso, reply("Reserva: " + $name + " " + $email + " " + $day + " x" + $n))',
  'w4-funnel':
    '$marked = false\nroot = Card("Embudo de conversión", [chart, act])\nchart = FunnelChart("De visita a pago", [["Visitas", 1000], ["Cuentas", 420], ["Prueba", 180], ["Pago", 64]])\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-heatmap':
    '$marked = false\nroot = Card("Mapa de actividad", [chart, act])\nchart = Heatmap("Actividad", ["Lun", "Mar", "Mié", "Jue"], ["9h", "12h", "15h", "18h"], [[3, 7, 9, 5], [4, 9, 12, 6], [2, 6, 10, 8], [5, 11, 14, 7]])\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-scatter':
    '$marked = false\nroot = Card("Nube de puntos", [chart, act])\nchart = ScatterChart("Altura y ventas", [Series("Norte", [[1, 12], [2, 19], [3, 24], [5, 31]], "success"), Series("Sur", [[1, 8], [2, 11], [4, 17], [6, 22]], "danger")])\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-stacked-bar':
    '$marked = false\nroot = Card("Ventas apiladas", [stacked, bars, act])\nstacked = StackedBarChart("Ventas por canal", ["Ene", "Feb", "Mar"], [Series("Web", [40, 55, 48]), Series("Tienda", [25, 30, 42]), Series("Socios", [12, 18, 15], "success")])\nbars = BarChart("Barras por serie", ["Ene", "Feb", "Mar"], [Series("Web", [40, 55, 48], "success"), Series("Tienda", [25, 30, 42], "danger")])\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-theme-anime-pastel':
    '$marked = false\nroot = Card("Anime Pastel", "Tema anime-pastel", [line, chart, act], {theme: "anime-pastel"})\nline = LineChart([["A", 3], ["B", 5], ["C", 4]])\nchart = BarChart("Barras", [["A", 40], ["B", 70], ["C", 55]], {highlight: "B"})\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-theme-crystal-fantasy':
    '$marked = false\nroot = Card("Crystal Fantasy", "Tema crystal-fantasy", [line, chart, act], {theme: "crystal-fantasy"})\nline = LineChart([["A", 3], ["B", 5], ["C", 4]])\nchart = BarChart("Barras", [["A", 40], ["B", 70], ["C", 55]], {highlight: "B"})\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-theme-cyberpunk':
    '$marked = false\nroot = Card("Cyberpunk", "Tema cyberpunk", [line, chart, act], {theme: "cyberpunk"})\nline = LineChart([["A", 3], ["B", 5], ["C", 4]])\nchart = BarChart("Barras", [["A", 40], ["B", 70], ["C", 55]], {highlight: "B"})\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-theme-ghibli-sage':
    '$marked = false\nroot = Card("Ghibli Sage", "Tema ghibli-sage", [line, chart, act], {theme: "ghibli-sage"})\nline = LineChart([["A", 3], ["B", 5], ["C", 4]])\nchart = BarChart("Barras", [["A", 40], ["B", 70], ["C", 55]], {highlight: "B"})\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-theme-neon-eva':
    '$marked = false\nroot = Card("Neon EVA", "Tema neon-eva", [line, chart, act], {theme: "neon-eva"})\nline = LineChart([["A", 3], ["B", 5], ["C", 4]])\nchart = BarChart("Barras", [["A", 40], ["B", 70], ["C", 55]], {highlight: "B"})\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w4-theme-terminal-retro':
    '$marked = false\nroot = Card("Terminal Retro", "Tema terminal-retro", [line, chart, act], {theme: "terminal-retro"})\nline = LineChart([["A", 3], ["B", 5], ["C", 4]])\nchart = BarChart("Barras", [["A", 40], ["B", 70], ["C", 55]], {highlight: "B"})\nact = Actions([Button("Marcar", toggle($marked), "primary")])',
  'w5-01-media':
    'root = Card("Medios y fuentes", [rich, srcs, vid, car, diff, act])\nrich = Rich(["Empieza ", ["negrita", "strong"], ", sigue en ", ["cursiva", "em"], " con ", ["código", "code"], ", un ", ["enlace", "https://example.com/docs"], " y un ", ["aviso", "warning"], "."])\nsrcs = Sources([["Example Docs", "https://example.com/docs", "La documentación oficial del producto."], ["Artículo de ejemplo", "https://blog.example.com/post", "Resumen breve de la fuente."]])\nvid = Video("https://example.com/clip.mp4", "Demo del producto", {muted: false, playing: false})\ncar = Carousel([["https://example.com/a.png", "Primera foto"], ["https://example.com/b.png", "Segunda foto"], "https://example.com/c.png"], "Fotos")\ndiff = DiffCard("src/x.js", "const a = 1\\nconst b = 2\\nconsole.log(a)", "const a = 1\\nconst b = 3\\nconsole.log(b)")\nact = Actions([Button("Copiar enlace", copy("https://example.com/docs")), Button("Responder", reply("Quiero ver el enlace"), "primary")])',
  'w5-02-data':
    'root = Card("Datos", [tbl, tick, wea, act])\ntbl = DataTable("Ventas", ["Mes", "Ventas", "Estado"], [["Ene", 1200, Badge("ok", "success")], ["Feb", 980, Badge("baja", "danger")], ["Mar", 1450, Badge("ok", "success")], ["Abr", 860, "revisión"], ["May", 1320, Badge("ok", "success")]], {search: true, sort: true, pageSize: 2})\ntick = Ticker("AAPL", 232.5, 2.4, [210, 218, 215, 224, 229, 232], {name: "Apple Inc."})\nwea = Weather("Madrid", 21, "Despejado", [["Vie", 22, 14, "sol"], ["Sáb", 24, 15], ["Dom", 19, 12, "lluvia"]])\nact = Actions([Button("Actualizar", reply("Actualiza los datos"))])',
  'w5-03-cards':
    'root = Card("Tarjetas y tablero", [prod1, prod2, board, act])\n$tablero = [["Por hacer", ["Comprar dominio", "Revisar diseño"]], ["En curso", ["Montar la landing"]], ["Hecho", ["Elegir plantilla"]]]\nprod1 = ProductCard("Camiseta logo", "https://example.com/shirt.png", 29, 4.8, reply("Quiero la camiseta"))\nprod2 = ProductCard("Taza", "https://example.com/mug.png", "$14.50", [4.5, 212], Button("Añadir", reply("Añado la taza")))\nboard = Kanban("Lanzamiento", [["Por hacer", ["Comprar dominio", "Revisar diseño"]], ["En curso", ["Montar la landing"]], ["Hecho", ["Elegir plantilla"]]], $tablero)\nact = Actions([Button("Avisar", reply("Tablero en marcha")), Button("Reiniciar", reset())])',
} satisfies Record<string, string>

/** The port of `rune-betterui` `lang.js` and its actions: helpers, precedence, state, actions and diagnostics. */

const empty: ProgramState = { card: emptyScope, shared: emptyScope }

/** The value of an expression, as `root`. */
const value = (expression: string, state: ProgramState = empty): Value => evaluateProgram(parseProgram(`root = ${expression}`), state).root

/** Narrows a value the test expects to be a component, an action or a map; a wrong shape fails the test. */
const component = (v: Value | undefined): ComponentValue => {
  if (isComponent(v)) return v
  throw new Error(`expected a component, got ${JSON.stringify(v)}`)
}
const action = (v: Value | undefined): ActionValue => {
  if (isAction(v)) return v
  throw new Error(`expected an action, got ${JSON.stringify(v)}`)
}
const record = (v: Value | undefined): { readonly [key: string]: Value } => {
  if (isRecord(v)) return v
  throw new Error(`expected a map, got ${JSON.stringify(v)}`)
}

const messages = (source: string): ReadonlyArray<string> => evaluateProgram(parseProgram(source), empty).diagnostics.map(d => `${d.line}: ${d.message}`)

/** A program whose `root` is a map of actions, and a way to press one of them. */
const actionsOf = (source: string) => {
  const program: Program = parseProgram(source)
  const press = (state: ProgramState, key: string) => {
    return runAction(program, state, action(record(evaluateProgram(program, state).root)[key]))
  }
  return { program, start: evaluateProgram(program, empty).state, press }
}

describe('program size', () => {
  it('refuses a program over the limit with one diagnostic, and runs one at it', () => {
    const line = 'root = Text("hi")\n'
    const atLimit = line + ' '.repeat(maxProgramLength - line.length)
    assert.strictEqual(parseProgram(atLimit).statements.length, 1)
    const over = parseProgram(atLimit + 'x')
    assert.strictEqual(over.statements.length, 0)
    assert.match(over.diagnostics[0]?.message ?? '', /over the 40000 limit/u)
  })
})

describe('helpers', () => {
  it('formats money, compact numbers and percentages like upstream', () => {
    assert.strictEqual(value('money(48210)'), '$48,210')
    assert.strictEqual(value('money(1240, "€")'), '€1,240')
    assert.strictEqual(value('money(12.5, "€")'), '€12.50')
    assert.strictEqual(value('money(1234.5, "EUR")'), '1,235 EUR')
    assert.strictEqual(value('money(-30, "€")'), '-€30')
    assert.strictEqual(value('compact(950)'), '950')
    assert.strictEqual(value('compact(12400)'), '12.4K')
    assert.strictEqual(value('compact(2500000)'), '2.5M')
    assert.strictEqual(value('compact(-3000000000)'), '-3B')
    assert.strictEqual(value('pct(12.345)'), '12.3%')
  })

  it('rounds numbers', () => {
    assert.strictEqual(value('round(3.14159, 2)'), 3.14)
    assert.strictEqual(value('round(2.5)'), 3)
    assert.strictEqual(value('round(1.23456789, 9)'), 1.234568)
    assert.strictEqual(value('fixed(3.14159)'), '3.14')
    assert.strictEqual(value('fixed(2, 0)'), '2')
    assert.strictEqual(value('floor(2.7)'), 2)
    assert.strictEqual(value('ceil(2.1)'), 3)
    assert.strictEqual(value('abs(-4)'), 4)
    assert.strictEqual(value('num("1.240,50")'), 1240.5)
    assert.strictEqual(value('num("12,5")'), 12.5)
    assert.strictEqual(value('num("1,240.50")'), 1240.5)
    assert.strictEqual(value('num("1,240")'), 1240)
    assert.strictEqual(value('num("nope")'), 0)
  })

  it('aggregates a list or the arguments themselves', () => {
    assert.strictEqual(value('sum([1, 2, 3])'), 6)
    assert.strictEqual(value('sum(1, 2)'), 3)
    assert.strictEqual(value('sum([{value: 2}, {value: "3"}])'), 5)
    assert.strictEqual(value('avg([2, 4])'), 3)
    assert.strictEqual(value('avg([])'), 0)
    assert.strictEqual(value('min([3, 1, 2])'), 1)
    assert.strictEqual(value('max(3, 9)'), 9)
    assert.strictEqual(value('len([1, 2])'), 2)
    assert.strictEqual(value('len("abc")'), 3)
    assert.strictEqual(value('count([true, false, 1, 0])'), 2)
    assert.strictEqual(value('count(["a", "b", "a"], "a")'), 2)
    assert.strictEqual(value('count([1, "1", 2], 1)'), 2)
  })

  it('handles text', () => {
    assert.strictEqual(value('join(["a", "b"])'), 'a, b')
    assert.strictEqual(value('join([1, 2.5], " + ")'), '1 + 2.5')
    assert.strictEqual(value('upper("ab")'), 'AB')
    assert.strictEqual(value('lower("AB")'), 'ab')
    assert.strictEqual(value('contains(["a", "b"], "b")'), true)
    assert.strictEqual(value('contains(["1"], 1)'), false)
    assert.strictEqual(value('contains("hello", "ell")'), true)
    assert.strictEqual(value('str(1.5)'), '1.5')
    assert.strictEqual(value('str(1 / 3)'), '0.33')
    assert.strictEqual(value('str([1, 2])'), '1, 2')
    assert.strictEqual(value('str(null)'), '')
    assert.strictEqual(value('plural(1, "item")'), 'item')
    assert.strictEqual(value('plural(2, "item")'), 'items')
    assert.strictEqual(value('plural(3, "person", "people")'), 'people')
  })

  it('reads maps and lists', () => {
    assert.strictEqual(value('pick({a: 1}, "a")'), 1)
    assert.strictEqual(value('pick({a: 1}, "b")'), null)
    assert.strictEqual(value('pick({a: 1}, "constructor")'), null)
    assert.strictEqual(value('pick([5, 6], 1)'), 6)
    assert.deepStrictEqual(value('keys({a: 1, b: 2})'), ['a', 'b'])
    assert.deepStrictEqual(value('keys([1])'), [])
    assert.deepStrictEqual(value('filter([0, 1, "", null, "x", false])'), [1, 'x'])
    assert.deepStrictEqual(value('range(3)'), [0, 1, 2])
    assert.strictEqual(list(value('range(500)')).length, 200)
    assert.deepStrictEqual(value('range(-1)'), [])
    assert.deepStrictEqual(value('checked(["a", "b", "c"], [true, false, 1])'), ['a', 'c'])
  })
})

describe('expressions', () => {
  it('follows upstream precedence', () => {
    assert.strictEqual(value('1 + 2 * 3'), 7)
    assert.strictEqual(value('(1 + 2) * 3'), 9)
    assert.strictEqual(value('-2 * 3'), -6)
    assert.strictEqual(value('10 - 4 - 3'), 3)
    assert.strictEqual(value('10 % 4'), 2)
    assert.strictEqual(value('1 < 2 == true'), true)
    assert.strictEqual(value('true || false && false'), true)
    assert.strictEqual(value('!false && false'), false)
    assert.strictEqual(value('!(1 > 2)'), true)
    assert.strictEqual(value('0 ? 1 : 2 > 1 ? "yes" : "no"'), 'yes')
    assert.strictEqual(value('1 + 1 == 2 ? "ok" : "ko"'), 'ok')
  })

  it('concatenates text and coerces numbers', () => {
    assert.strictEqual(value('"a" + 1 + 2'), 'a12')
    assert.strictEqual(value('1 + 2 + "a"'), '3a')
    assert.strictEqual(value('"2" * "3"'), 6)
    assert.strictEqual(value('1 / 0'), 0)
    assert.strictEqual(value('5 % 0'), 0)
    assert.strictEqual(value('-"4"'), -4)
  })

  it('compares loosely, like JavaScript', () => {
    assert.strictEqual(value('"1" == 1'), true)
    assert.strictEqual(value('true == 1'), true)
    assert.strictEqual(value('null == 0'), false)
    assert.strictEqual(value('null != null'), false)
    assert.strictEqual(value('"b" > "a"'), true)
    assert.strictEqual(value('"10" < 9'), false)
    assert.strictEqual(value('2 >= 2 && 1 <= 0'), false)
  })

  it('returns operands from && and ||', () => {
    assert.strictEqual(value('0 || "x"'), 'x')
    assert.strictEqual(value('null && 1'), null)
    assert.strictEqual(value('"a" && "b"'), 'b')
  })

  it('reads members and indexes, negative ones from the end', () => {
    assert.strictEqual(value('{a: {b: 5}}.a.b'), 5)
    assert.strictEqual(value('{a: 1}["a"]'), 1)
    assert.strictEqual(value('[1, 2, 3][-1]'), 3)
    assert.strictEqual(value('[1, 2, 3][9]'), null)
    assert.strictEqual(value('"abc".length'), null)
    assert.deepStrictEqual(value('{"x y": 1, 2: true, _tag: "no",}'), { 'x y': 1, 2: true })
    assert.deepStrictEqual(value('[1, "two", true, null, .5, 1_000,]'), [1, 'two', true, null, 0.5, 1000])
  })

  it('reads strings with every quote and escape', () => {
    assert.strictEqual(value(String.raw`"a\"b" + 'c' + ${'`'}d${'`'} + "\n\t\\"`), 'a"bcd\n\t\\')
  })

  it('resolves names defined further down', () => {
    const { root } = evaluateProgram(parseProgram('root = Card(title, [body])\nbody = Text(title + "!")\ntitle = "Hi"'), empty)
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Card', args: ['Hi', [{ _tag: 'Component', name: 'Text', args: ['Hi!'] }]] })
  })

  it('makes components of capitalised calls and unknown names, actions of action calls', () => {
    const card = component(value('Card("T", [Nope(1)], {x: set($a, 1)})'))
    assert.deepStrictEqual(card.args[1], [{ _tag: 'Component', name: 'Nope', args: [1] }])
    assert.isTrue(isAction(record(card.args[2])['x']))
  })

  it('passes a bare $x or @x argument of a component as a binding with its current value', () => {
    const program = parseProgram('$name = "Ada"\n@team = ["a"]\nroot = Card([Input("Name", $name), MultiSelect("Team", ["a", "b"], @team)], [$name])')
    const { root } = evaluateProgram(program, empty)
    const card = component(root)
    const [input, multi] = list(card.args[0]).map(component)
    assert.deepStrictEqual(input?.args[1], { _tag: 'Binding', name: 'name', scope: 'card', value: 'Ada' })
    assert.deepStrictEqual(multi?.args[2], { _tag: 'Binding', name: 'team', scope: 'shared', value: ['a'] })
    assert.isTrue(isBinding(input?.args[1]))
    assert.deepStrictEqual(card.args[1], ['Ada'], 'a $x inside a list is its value')
  })

  it('reads the card id from a literal id in a Card map', () => {
    assert.strictEqual(parseProgram('root = Card("T", [], {id: "trip"})').cardId, 'trip')
    assert.strictEqual(parseProgram('root = Surface({id: 7})').cardId, '7')
    assert.strictEqual(parseProgram('root = Card("T", [], {id: name})\nname = "x"').cardId, null)
    assert.strictEqual(parseProgram('root = Card("T", [])').cardId, null)
  })
})

describe('state', () => {
  const source = '$n = 1\n@who = "Ada"\nroot = Text(str($n) + " " + @who)'

  it('declares $ and @ state with their initial values', () => {
    const { state, root } = evaluateProgram(parseProgram(source), empty)
    assert.deepStrictEqual(state.card, { vars: { n: 1 }, initials: { n: 1 } })
    assert.deepStrictEqual(state.shared, { vars: { who: 'Ada' }, initials: { who: 'Ada' } })
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Text', args: ['1 Ada'] })
  })

  it('keeps the person`s values and the first initials across re-evaluation', () => {
    const changed: ProgramState = { card: { vars: { n: 7 }, initials: { n: 1 } }, shared: emptyScope }
    const again = evaluateProgram(parseProgram('$n = 100\n$fresh = [1]\nroot = Text(str($n))'), changed)
    assert.deepStrictEqual(again.state.card, { vars: { n: 7, fresh: [1] }, initials: { n: 1, fresh: [1] } })
    assert.deepStrictEqual(again.root, { _tag: 'Component', name: 'Text', args: ['7'] })
  })

  it('starts an undeclared Stepper value at its minimum, so the reply sends what the card shows', () => {
    const { program, start, press } = actionsOf(
      'root = {go: Stepper("Seats", $n, 1, 8), send: reply("Seats: " + $n), opts: Stepper("Kids", $k, {min: 2}), free: Stepper("Any", $a)}',
    )
    const root = record(evaluateProgram(program, start).root)
    assert.deepStrictEqual(component(root['go']).args[1], { _tag: 'Binding', name: 'n', scope: 'card', value: 1 })
    assert.deepStrictEqual(component(root['opts']).args[1], { _tag: 'Binding', name: 'k', scope: 'card', value: 2 })
    assert.deepStrictEqual(component(root['free']).args[1], { _tag: 'Binding', name: 'a', scope: 'card', value: null }, 'no minimum: left unset')
    assert.deepStrictEqual(press(start, 'send').effects, [{ _tag: 'Reply', text: 'Seats: 1', mode: 'once' }])
    const moved: ProgramState = { card: { vars: { n: 5 }, initials: {} }, shared: emptyScope }
    assert.deepStrictEqual(press(moved, 'send').effects, [{ _tag: 'Reply', text: 'Seats: 5', mode: 'once' }], 'a value the person set is kept')
  })

  it('lets the first card to declare a shared name win', () => {
    const thread: ProgramState = { card: emptyScope, shared: { vars: { who: 'Grace' }, initials: {} } }
    const { state, root } = evaluateProgram(parseProgram(source), thread)
    assert.deepStrictEqual(state.shared, { vars: { who: 'Grace' }, initials: { who: 'Grace' } })
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Text', args: ['1 Grace'] })
  })

  it('keeps card and shared scopes apart even under one name', () => {
    const { state } = evaluateProgram(parseProgram('$x = "card"\n@x = "thread"\nroot = Text($x + @x)'), empty)
    assert.strictEqual(state.card.vars['x'], 'card')
    assert.strictEqual(state.shared.vars['x'], 'thread')
  })

  it('lets a name read state declared after it', () => {
    const { root } = evaluateProgram(parseProgram('$a = double\ndouble = $b * 2\n$b = 4\nroot = Text(str(double))'), empty)
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Text', args: ['8'] })
  })
})

describe('actions', () => {
  const source = [
    '$n = 1',
    '$on = false',
    '$tags = ["a"]',
    '@who = "Ada"',
    'root = {',
    '  inc: set($n, $n + 1),',
    '  name: set(@who, "Grace"),',
    '  flip: toggle($on),',
    '  add: push($tags, "b"),',
    '  tag: toggleIn($tags, "a"),',
    '  drop: remove($tags, "a"),',
    '  undo: reset($n),',
    '  undoWho: reset(@who),',
    '  all: reset(),',
    '  ask: reply("n is " + $n),',
    '  more: reply("again", "multi"),',
    '  blank: reply("   "),',
    '  web: open("https://example.org"),',
    '  bad: open("javascript:alert(1)"),',
    '  clip: copy("code " + @who),',
    '  steps: seq(set($n, 5), reply("now " + $n), copy(str($n * 2))),',
    '  named: seq(go),',
    '}',
    'go = set($n, 42)',
  ].join('\n')

  it('writes card and shared state', () => {
    const { start, press } = actionsOf(source)
    assert.strictEqual(press(start, 'inc').state.card.vars['n'], 2)
    assert.strictEqual(press(press(start, 'inc').state, 'inc').state.card.vars['n'], 3)
    const named = press(start, 'name')
    assert.strictEqual(named.state.shared.vars['who'], 'Grace')
    assert.deepStrictEqual(named.state.card, start.card)
    assert.deepStrictEqual(named.effects, [])
  })

  it('toggles, pushes, toggles in and removes', () => {
    const { start, press } = actionsOf(source)
    assert.strictEqual(press(start, 'flip').state.card.vars['on'], true)
    assert.strictEqual(press(press(start, 'flip').state, 'flip').state.card.vars['on'], false)
    assert.deepStrictEqual(press(start, 'add').state.card.vars['tags'], ['a', 'b'])
    const out = press(start, 'tag').state
    assert.deepStrictEqual(out.card.vars['tags'], [])
    assert.deepStrictEqual(press(out, 'tag').state.card.vars['tags'], ['a'])
    assert.deepStrictEqual(press(press(start, 'add').state, 'drop').state.card.vars['tags'], ['b'])
  })

  it('resets one name, or everything and unlocks the card', () => {
    const { start, press } = actionsOf(source)
    const changed = press(press(press(start, 'inc').state, 'name').state, 'add').state
    const one = press(changed, 'undo')
    assert.strictEqual(one.state.card.vars['n'], 1)
    assert.deepStrictEqual(one.state.card.vars['tags'], ['a', 'b'])
    assert.deepStrictEqual(one.effects, [])
    assert.strictEqual(press(changed, 'undoWho').state.shared.vars['who'], 'Ada')
    const all = press(changed, 'all')
    assert.deepStrictEqual(all.state.card.vars, start.card.vars)
    assert.strictEqual(all.state.shared.vars['who'], 'Ada')
    assert.deepStrictEqual(all.effects, [{ _tag: 'Unlock' }])
  })

  it('replies once by default, or multi', () => {
    const { start, press } = actionsOf(source)
    assert.deepStrictEqual(press(start, 'ask').effects, [{ _tag: 'Reply', text: 'n is 1', mode: 'once' }])
    assert.deepStrictEqual(press(start, 'more').effects, [{ _tag: 'Reply', text: 'again', mode: 'multi' }])
    assert.deepStrictEqual(press(start, 'blank').effects, [])
  })

  it('opens only web links and copies text', () => {
    const { start, press } = actionsOf(source)
    assert.deepStrictEqual(press(start, 'web').effects, [{ _tag: 'Open', url: 'https://example.org' }])
    assert.deepStrictEqual(press(start, 'bad').effects, [])
    assert.deepStrictEqual(press(start, 'clip').effects, [{ _tag: 'Copy', text: 'code Ada' }])
  })

  it('runs seq in order, each step seeing the previous one', () => {
    const { start, press } = actionsOf(source)
    const out = press(start, 'steps')
    assert.strictEqual(out.state.card.vars['n'], 5)
    assert.deepStrictEqual(out.effects, [
      { _tag: 'Reply', text: 'now 5', mode: 'once' },
      { _tag: 'Copy', text: '10' },
    ])
    assert.strictEqual(press(start, 'named').state.card.vars['n'], 42)
  })

  it('ignores an action whose target is not state', () => {
    const program = parseProgram('x = 1\nroot = set(x, 2)')
    const { root, state } = evaluateProgram(program, empty)
    const out = runAction(program, state, action(root))
    assert.deepStrictEqual(out, { state, effects: [] })
  })
})

describe('diagnostics', () => {
  it('leaves out bad lines with their line numbers, and the rest still renders', () => {
    const source = [
      '// a comment',
      '# a heading',
      'root = Card("T", [a, b])',
      'a = 1 +',
      'oops',
      'b = [',
      '  1,',
      '  2 // two',
      ']',
      'c = "open',
      'd = 1 ~ 2',
    ].join('\n')
    const program = parseProgram(source)
    assert.deepStrictEqual(
      program.statements.map(s => [s.name, s.line]),
      [
        ['root', 3],
        ['b', 6],
      ],
    )
    assert.deepStrictEqual(
      program.diagnostics.map(d => d.line),
      [4, 5, 10],
    )
    assert.deepStrictEqual(messages(source), [
      '4: a: unexpected the end of the statement',
      '5: not a statement: write name = expression, $name = expression or @name = expression',
      '10: unfinished statement: a bracket or a string is still open',
      '3: unknown name a',
    ])
    const { root } = evaluateProgram(program, empty)
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Card', args: ['T', [null, [1, 2]]] })
  })

  it('reports an unexpected character', () => {
    assert.deepStrictEqual(messages('root = 1 ~ 2'), ['1: root: unexpected character ~'])
  })

  it('reports cycles on every line involved and leaves those names out', () => {
    const source = 'root = Card([Text(a), Text(ok)])\na = b\nb = c + 1\nc = a\nok = "fine"\nself = self + 1'
    const { root, diagnostics } = evaluateProgram(parseProgram(source), empty)
    assert.deepStrictEqual(
      diagnostics.map(d => `${d.line}: ${d.message}`),
      ['2: cycle: a → b → c → a', '3: cycle: a → b → c → a', '4: cycle: a → b → c → a', '6: cycle: self → self'],
    )
    assert.deepStrictEqual(root, {
      _tag: 'Component',
      name: 'Card',
      args: [
        [
          { _tag: 'Component', name: 'Text', args: [null] },
          { _tag: 'Component', name: 'Text', args: ['fine'] },
        ],
      ],
    })
  })

  it('names unknown helpers and state read without its $', () => {
    assert.deepStrictEqual(messages('$n = 1\nroot = Card([text("x"), Text(str(n))])'), [
      '2: unknown helper text: it draws nothing',
      '2: n is card state: write $n',
    ])
  })

  it('reports a program with no root', () => {
    assert.deepStrictEqual(messages('a = 1'), ['1: no root statement: the card draws nothing'])
    assert.deepStrictEqual(messages(''), [])
  })

  it('never throws on garbage', () => {
    for (const source of ['root = ((((', '= 1', 'root = {a 1}', 'root = .', 'root = @', '$ = 1', 'root = [1,,2]', 'root = a.1']) {
      const { root, diagnostics } = evaluateProgram(parseProgram(source), empty)
      assert.isNotEmpty(diagnostics, source)
      assert.isFalse(isComponent(root))
    }
  })
})

describe('upstream sample programs', () => {
  const programs = Object.entries(upstreamPrograms)

  it('has the 52 upstream programs', () => {
    assert.strictEqual(programs.length, 52)
  })

  for (const [name, source] of programs) {
    it(`${name} parses and evaluates to a component with no diagnostics`, () => {
      const program = parseProgram(source)
      assert.deepStrictEqual(program.diagnostics, [])
      const evaluation = evaluateProgram(program, empty)
      assert.deepStrictEqual(evaluation.diagnostics, [])
      assert.isTrue(isComponent(evaluation.root))
    })
  }

  it('keeps the card ids upstream reads', () => {
    assert.strictEqual(parseProgram(upstreamPrograms['w2-1-viaje']).cardId, 'w2-viaje')
    assert.strictEqual(parseProgram(upstreamPrograms['w2-2-pago']).cardId, 'w2-pago')
  })

  it('presses through the shared trip card', () => {
    const program = parseProgram(upstreamPrograms['w2-1-viaje'])
    let state = evaluateProgram(program, empty).state
    const buttons = () => {
      const card = component(evaluateProgram(program, state).root)
      const actions = component(list(card.args[2])[2])
      return list(actions.args[0]).map(b => action(component(b).args[1]))
    }
    const [addMuseum, removeMuseum, onePlus, , addView, reply] = buttons()
    for (const press of [removeMuseum, addMuseum, addView, onePlus]) state = runAction(program, state, action(press)).state
    assert.deepStrictEqual(state.shared.vars['favoritos'], ['Museo', 'Mirador'])
    assert.deepStrictEqual(runAction(program, state, action(buttons()[5])).effects, [{ _tag: 'Reply', text: 'Viaje a Lisboa con 3 personas', mode: 'multi' }])
    assert.isTrue(isAction(reply))
  })
})
