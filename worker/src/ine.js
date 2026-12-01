/**
 * Consulta en directo al INE (API pública Tempus3) para el agente del observatorio.
 *
 * Sirve para lo que el observatorio no trae: otros municipios, la provincia, Andalucía
 * o España, y estadísticas que no están en el panel. Sigue el mismo orden que el MCP
 * oficial del INE (operación → tabla → variables → datos), con tres herramientas:
 *
 *   ine_buscar_tablas   operaciones y tablas que encajan con el tema
 *   ine_variables       variables de una tabla y sus valores, con el filtro «FK_Variable:Id»
 *   ine_datos           series de la tabla con esos filtros
 *
 * Cada serie que devuelve ine_datos se guarda en el almacén de la conversación con id
 * «INE:<código>», así que consultar_serie y calcular funcionan con ella igual que con
 * las del observatorio, y el modelo sigue sin hacer cuentas.
 *
 * El INE responde a veces 200 con el cuerpo vacío cuando se le pide seguido: se reintenta.
 */

const API = "https://servicios.ine.es/wstempus/js/ES/";
const MAX_SALIDA = 7000;     // caracteres por resultado de herramienta
const MAX_SERIES = 12;       // series por consulta de datos
const MAX_NULT = 60;         // periodos por serie

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const recorta = (t) => (t.length > MAX_SALIDA ? t.slice(0, MAX_SALIDA) + "\n(… resultado recortado: afina la búsqueda)" : t);

export const urlTabla = (t) => `https://www.ine.es/jaxiT3/Tabla.htm?t=${t}`;

async function ine(ruta, cacheSeg = 3600) {
  for (let i = 0; i < 3; i++) {
    let r;
    try {
      r = await fetch(API + ruta, { cf: { cacheTtl: cacheSeg, cacheEverything: true } });
    } catch {
      await espera(1200 * (i + 1));   // corte de red: se reintenta igual que una respuesta vacía
      continue;
    }
    if (r.ok) {
      const txt = await r.text();
      if (txt.trim()) return JSON.parse(txt);
    } else if (r.status !== 429 && r.status < 500) {
      throw new Error(`El INE responde ${r.status} a ${ruta}.`);
    }
    await espera(1200 * (i + 1));
  }
  throw new Error("El INE no responde ahora mismo; prueba de nuevo en un momento.");
}

// Cuenta cuántas palabras de la búsqueda aparecen en el texto (con tolerancia a plurales).
function coincidencias(texto, palabras) {
  const t = norm(texto);
  return palabras.filter((w) => t.includes(w.length > 4 ? w.slice(0, -1) : w)).length;
}
const palabrasDe = (s) => norm(s).split(/[^a-z0-9ñ]+/).filter((w) => w.length > 2 && !["los", "las", "del", "por", "con", "para", "una", "que"].includes(w));

// Periodo del INE → formato del observatorio ('AAAA', 'AAAA-MM'; trimestre = su último mes).
function periodo(p) {
  const a = String(p.Anyo), c = String(p.T3_Periodo || "A");
  let m;
  if ((m = c.match(/^M(\d{2})$/))) return { p: `${a}-${m[1]}`, frec: "mensual" };
  if ((m = c.match(/^T(\d)$/))) return { p: `${a}-${String(+m[1] * 3).padStart(2, "0")}`, frec: "trimestral" };
  if ((m = c.match(/^S(\d)$/))) return { p: `${a}-${String(+m[1] * 6).padStart(2, "0")}`, frec: "semestral" };
  return { p: a, frec: "anual" };
}

export const HERRAMIENTAS_INE = [
  {
    name: "ine_buscar_tablas",
    description: "Busca en el INE (fuera del observatorio) las estadísticas y tablas sobre un tema. Úsala SOLO cuando el observatorio no tenga el dato: otros municipios, la provincia, Andalucía, España o estadísticas que no están en el panel. Sin 'operacion' devuelve las operaciones estadísticas que encajan con 'texto' (id y nombre). Con 'operacion' (id devuelto antes) devuelve las tablas de esa operación que encajan con 'texto' (id, nombre, periodicidad y primer año). Pon en 'texto' palabras del tema y del nivel territorial, por ejemplo 'paro municipios' o 'nacimientos capitales principales municipios'.",
    input_schema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Palabras clave del tema." },
        operacion: { type: "string", description: "Id de la operación (opcional) para listar sus tablas." },
      },
      required: ["texto"],
    },
    eager_input_streaming: true,
  },
  {
    name: "ine_variables",
    description: "Devuelve las variables de una tabla del INE y sus valores, cada uno con el filtro listo para ine_datos en formato 'FK_Variable:Id'. Las variables con muchos valores (municipios, provincias…) solo muestran los que coinciden con 'texto' (por ejemplo 'Estepona Benalmádena total'); si no pones texto verás los primeros. Elige un valor por variable (normalmente 'Total' en las que no te interesen).",
    input_schema: {
      type: "object",
      properties: {
        tabla: { type: "string", description: "Id de la tabla, tal como lo da ine_buscar_tablas." },
        texto: { type: "string", description: "Palabras para localizar valores (lugares, sexo, edad…)." },
      },
      required: ["tabla"],
    },
    eager_input_streaming: true,
  },
  {
    name: "ine_datos",
    description: "Descarga datos de una tabla del INE con filtros 'FK_Variable:Id' sacados de ine_variables (uno o más valores por variable). Devuelve cada serie con su código, unidad y datos, y la deja disponible con id 'INE:<código>' para consultar_serie y calcular. Usa 'periodos' para limitar cuántos periodos recientes traer (por defecto 24, máximo 60).",
    input_schema: {
      type: "object",
      properties: {
        tabla: { type: "string" },
        filtros: { type: "array", items: { type: "string" }, description: "Filtros 'FK_Variable:Id', por ejemplo ['19:2545', '18:451']." },
        periodos: { type: "integer", description: "Número de periodos más recientes (1-60)." },
      },
      required: ["tabla", "filtros"],
    },
    eager_input_streaming: true,
  },
];

export const esHerramientaIne = (nombre) => nombre.startsWith("ine_");

export function fraseIne(nombre, ent) {
  if (nombre === "ine_buscar_tablas") return ent.operacion ? `Buscando tablas del INE sobre «${ent.texto}»` : `Buscando en el INE: «${ent.texto}»`;
  if (nombre === "ine_variables") return `Revisando la tabla ${ent.tabla} del INE`;
  if (nombre === "ine_datos") return `Descargando datos del INE (tabla ${ent.tabla})`;
  return "Consultando el INE";
}

const soloDigitos = (v) => typeof v === "string" && /^\d{1,7}$/.test(v.trim());

export async function ejecutarIne(nombre, ent, SERIES) {
  if (nombre === "ine_buscar_tablas") {
    if (typeof ent.texto !== "string") throw new Error("'texto' debe ser una cadena.");
    const palabras = palabrasDe(ent.texto);
    if (ent.operacion != null && ent.operacion !== "") {
      if (!soloDigitos(String(ent.operacion))) throw new Error("'operacion' debe ser el id numérico de una operación.");
      const tablas = await ine(`TABLAS_OPERACION/${String(ent.operacion).trim()}`);
      if (!Array.isArray(tablas) || !tablas.length) return "Esa operación no tiene tablas en la API del INE.";
      const per = { 1: "mensual", 3: "trimestral", 6: "semestral", 12: "anual" };
      const filas = tablas.map((t) => ({ t, n: palabras.length ? coincidencias(`${t.Nombre} ${t.Codigo || ""}`, palabras) : 1 }))
        .filter((f) => f.n > 0).sort((a, b) => b.n - a.n).slice(0, 40);
      if (!filas.length) return `Ninguna de las ${tablas.length} tablas encaja con «${ent.texto}». Prueba con otras palabras o con texto vacío.`;
      return recorta(filas.map(({ t }) =>
        `${t.Id} | ${t.Nombre.trim()}${t.Codigo ? ` [${t.Codigo}]` : ""} | ${per[t.FK_Periodicidad] || "periodicidad " + t.FK_Periodicidad} | desde ${t.Anyo_Periodo_ini || "?"}${t.Anyo_Periodo_fin ? " hasta " + t.Anyo_Periodo_fin + " (CERRADA)" : ""}`).join("\n"));
    }
    const ops = await ine("OPERACIONES_DISPONIBLES", 86400);
    const filas = ops.map((o) => ({ o, n: palabras.length ? 2 * coincidencias(o.Nombre, palabras) + coincidencias(o.Descripcion || "", palabras) : 1 }))
      .filter((f) => f.n > 0).sort((a, b) => b.n - a.n).slice(0, 20);
    if (!filas.length) return "Ninguna operación del INE encaja. Prueba con otras palabras.";
    return filas.map(({ o }) => `${o.Id} | ${o.Codigo} | ${o.Nombre.trim()}`).join("\n") +
      "\n\nSiguiente paso: ine_buscar_tablas con 'operacion' para ver sus tablas.";
  }

  if (nombre === "ine_variables") {
    if (!soloDigitos(String(ent.tabla ?? ""))) throw new Error("'tabla' debe ser el id numérico de una tabla.");
    const t = String(ent.tabla).trim();
    const grupos = await ine(`GRUPOS_TABLA/${t}`);
    if (!Array.isArray(grupos) || !grupos.length) return `La tabla ${t} no existe o no tiene variables.`;
    const palabras = palabrasDe(ent.texto || "");
    const bloques = [];
    for (const g of grupos) {
      const vals = await ine(`VALORES_GRUPOSTABLA/${t}/${g.Id}`);
      let lista = Array.isArray(vals) ? vals : [];
      let nota = "";
      if (lista.length > 25) {
        const filtrados = palabras.length ? lista.filter((v) => coincidencias(v.Nombre, palabras) > 0 || /^total/i.test(v.Nombre) || /todas/i.test(v.Nombre)) : [];
        nota = filtrados.length ? ` (${filtrados.length} de ${lista.length} valores, filtrados por «${ent.texto}»)` : ` (primeros 15 de ${lista.length}; usa 'texto' para buscar uno concreto)`;
        lista = filtrados.length ? filtrados.slice(0, 40) : lista.slice(0, 15);
      }
      bloques.push(`Variable «${g.Nombre}»${nota}:\n` + lista.map((v) => `  ${v.FK_Variable}:${v.Id} = ${v.Nombre}${v.Codigo ? ` [${v.Codigo}]` : ""}`).join("\n"));
    }
    return recorta(`Tabla ${t} (${urlTabla(t)})\n` + bloques.join("\n") +
      "\n\nPara ine_datos usa los filtros de la izquierda tal cual (FK_Variable:Id), uno por variable que quieras fijar.");
  }

  if (nombre === "ine_datos") {
    if (!soloDigitos(String(ent.tabla ?? ""))) throw new Error("'tabla' debe ser el id numérico de una tabla.");
    if (!Array.isArray(ent.filtros) || !ent.filtros.length || !ent.filtros.every((f) => typeof f === "string" && /^\d+:\d+$/.test(f.trim())))
      throw new Error("'filtros' debe ser una lista de 'FK_Variable:Id' sacados de ine_variables.");
    const t = String(ent.tabla).trim();
    const n = Math.min(MAX_NULT, Math.max(1, parseInt(ent.periodos ?? 24, 10) || 24));
    const qs = ent.filtros.map((f) => `tv=${f.trim()}`).join("&");
    const datos = await ine(`DATOS_TABLA/${t}?${qs}&nult=${n}&tip=A`, 600);
    if (!Array.isArray(datos) || !datos.length) return "Con esos filtros la tabla no devuelve ninguna serie. Revisa que cada filtro sea de una variable distinta o añade el valor 'Total' de las que falten.";
    let aviso = "";
    let lista = datos;
    if (lista.length > MAX_SERIES) {
      aviso = `\n(La consulta devuelve ${datos.length} series; se muestran ${MAX_SERIES}. Fija más variables para acotar.)`;
      lista = lista.slice(0, MAX_SERIES);
    }
    const textos = lista.map((s) => {
      const pts = (s.Data || []).filter((d) => d.Valor != null).map((d) => ({ ...periodo(d), v: d.Valor, prov: /provisional|avance/i.test(d.T3_TipoDato || "") }))
        .sort((a, b) => (a.p < b.p ? -1 : 1));
      const id = `INE:${s.COD}`;
      const frec = pts[0]?.frec || "anual";
      const unidad = [s.T3_Unidad, String(s.T3_Escala || "").trim()].filter(Boolean).join(" ") || "—";
      SERIES[id] = {
        nombre: s.Nombre.trim(), unidad, frecuencia: frec, ambito: "según el nombre de la serie (dato del INE, fuera del observatorio)",
        fuente: `INE, tabla ${t} (${urlTabla(t)})`, nota: "Dato consultado en directo al INE; no forma parte del observatorio.",
        puntos: pts.map((x) => [x.p, x.v]), claves: "",
      };
      return `${id} | ${s.Nombre.trim()} | ${unidad} | ${frec}\n` +
        (pts.length ? pts.map((x) => `  ${x.p}: ${x.v}${x.prov ? " (provisional)" : ""}`).join("\n") : "  (sin datos)");
    });
    return recorta(`Fuente: INE, tabla ${t} — ${urlTabla(t)}\n` + textos.join("\n") + aviso +
      "\n\nEstas series ya se pueden usar con consultar_serie y calcular por su id 'INE:…'.");
  }

  throw new Error(`Herramienta desconocida: ${nombre}`);
}
