import { listarIdsTrabajosDelAutor } from '../repositories/autoriaRepository.js'
import {
  sequelize,
  AsignacionRevision,
  Criterio,
  Decision,
  Revision,
  RevisionCriterio,
  Trabajo,
} from '../models/index.js'

// HU5 · Controller de la evaluación, el consolidado y el dictamen.
// No usa service ni repository: cada función valida, consulta con los models de Sequelize
// y responde en el mismo archivo. La bandeja (GET /usuarios/asignaciones) sí usa las cinco capas,
// porque vive en el módulo de usuarios que compartimos con la Historia 1.

// Map que traduce la recomendación del front (español) al valor que guarda la base (inglés).
// Se usa al guardar: recomendaciones.get('aceptar') → 'accept'. Con has() se valida que exista.
const recomendaciones = new Map([
  ['aceptar', 'accept'],
  ['observaciones', 'revisions'],
  ['rechazar', 'reject'],
])
// Traducción inversa (inglés → español) para responder al front. La usan las fichas.
const recomendacionPublica = { accept: 'aceptar', revisions: 'observaciones', reject: 'rechazar' }
// Resultados válidos del dictamen del comité (solo aceptar o rechazar).
const resultados = new Map([['aceptar', 'accept'], ['rechazar', 'reject']])
const estadosTrabajo = {
  draft: 'Borrador',
  submitted: 'Enviado',
  under_review: 'En revisión',
  accepted: 'Aceptado',
  rejected: 'Rechazado',
}
// Asociaciones que se repiten en varios include: autor, eje temático y tipo de trabajo.
const datosTrabajo = ['owner', 'thematicAxis', 'workType']
const datosAsignacion = ['reviewer', { association: 'work', include: datosTrabajo }]

// Valida el :id de la URL antes de consultar la base: entero positivo y dentro del límite
// de un INTEGER de PostgreSQL. Así no se gasta una consulta con un id basura.
function idValido(id) {
  return /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647
}

// Respuesta de error única para 400, 404 y 409: { status: 'error', mensaje }.
// solicitarApi (front) lee ese mensaje y lanza un ErrorApi.
function error(res, codigo, mensaje) {
  return res.status(codigo).json({ status: 'error', mensaje })
}

// "Fichas": traducen una fila de la base (columnas en inglés) al objeto en español que espera el front.
// Se escriben una vez y las usan varias funciones; si cambia una columna, solo se toca la ficha.
function participante(usuario) {
  const roles = { author: 'autor', reviewer: 'revisor', both: 'ambos', committee: 'comite' }
  return {
    id: usuario.id,
    nombre: usuario.fullName,
    correo: usuario.email,
    rol: roles[usuario.role],
    institucion: usuario.institution,
  }
}

function fichaTrabajo(trabajo) {
  return {
    id: trabajo.id,
    codigo: trabajo.code,
    titulo: trabajo.title,
    eje: trabajo.thematicAxis?.name,
    tipo: trabajo.workType?.name,
    estado: estadosTrabajo[trabajo.status],
    autorId: trabajo.ownerId,
    resumen: trabajo.abstract,
    documentUrl: trabajo.documentUrl ?? null,
  }
}

function fichaDecision(decision) {
  if (!decision) return null
  return {
    id: decision.id,
    trabajoId: decision.workId,
    resultado: recomendacionPublica[decision.result],
    retroalimentacion: decision.feedback,
    estado: decision.status === 'published' ? 'publicada' : 'borrador',
    fechaPublicacion: decision.publishedAt,
  }
}

// Ficha de una revisión. Si recibe el catálogo de criterios (borradores), junta el catálogo con las
// notas guardadas: los criterios que aún no tienen nota salen vacíos (score null) para que el
// formulario muestre todos. Si no recibe catálogo (enviadas), usa las notas tal como se guardaron.
function fichaRevision(revision, asignacion, catalogo = []) {
  // Map criterioId → nota, para encontrar la nota de cada criterio sin recorrer la lista.
  const notas = new Map(revision.scores.map(nota => [nota.criterionId, nota]))
  const criterios = catalogo.length
    ? catalogo.map(criterio => notas.get(criterio.id) ?? {
      criterionId: criterio.id,
      criterionName: criterio.name,
      criterionWeight: criterio.weight,
      score: null,
      comment: '',
    })
    : revision.scores
  return {
    id: revision.id,
    trabajoId: asignacion.workId,
    revisorId: asignacion.reviewerId,
    fechaLimite: asignacion.dueDate,
    actualizadaEn: revision.submittedAt ?? revision.updatedAt,
    estado: revision.status === 'submitted' ? 'enviada' : 'borrador',
    recomendacion: recomendacionPublica[revision.recommendation] ?? '',
    comentarioAutor: revision.authorComment,
    comentarioComite: revision.committeeComment,
    criterios: criterios.map(nota => ({
      id: nota.id ?? null,
      revisionId: revision.id,
      criterioId: nota.criterionId,
      puntaje: nota.score,
      comentario: nota.comment,
      criterio: { id: nota.criterionId, nombre: nota.criterionName, peso: nota.criterionWeight },
    })),
  }
}

// Promedio ponderado: Σ(puntaje × peso) / Σ pesos, solo con los criterios que tienen nota.
// Redondea a un decimal. Devuelve null si no hay ninguna nota.
// Ejemplo: 16·25 + 14·30 + 18·20 + 15·25 = 1555 → 1555 / 100 = 15.6
function notaPonderada(notas) {
  const calificadas = notas.filter(nota => nota.score !== null)
  const pesoTotal = calificadas.reduce((total, nota) => total + nota.criterionWeight, 0)
  if (!pesoTotal) return null
  const suma = calificadas.reduce((total, nota) => total + nota.score * nota.criterionWeight, 0)
  return Math.round(suma * 10 / pesoTotal) / 10
}

// GET /revisiones · Pantalla 2 (Evaluación) y Pantalla 3 (Consolidado).
// El usuario sale de la sesión (res.locals.usuario, lo deja autenticar), nunca del front.
export async function revisiones(req, res) {
  const usuario = res.locals.usuario
  const filas = await Revision.findAll({
    order: [['id', 'ASC']],
    include: [
      {
        association: 'assignment',
        include: datosAsignacion,
        // Ternario: el comité no tiene filtro (undefined → trae todas);
        // el revisor solo ve las suyas (WHERE reviewer_id = su id).
        where: usuario.rol === 'committee' ? undefined : { reviewerId: usuario.id },
      },
      'scores',
    ],
  })
  // Para los borradores se buscan los criterios de su edición (Set = ediciones sin repetir),
  // así el formulario muestra todos los criterios aunque todavía no tengan nota.
  const ediciones = [...new Set(filas.filter(r => r.status === 'draft').map(r => r.assignment.work.editionId))]
  const criterios = ediciones.length
    ? await Criterio.findAll({ where: { editionId: ediciones }, order: [['id', 'ASC']] })
    : []
  return res.json({
    status: 'success',
    data: filas.map(revision => {
      const { assignment: asignacion } = revision
      return {
        ...fichaRevision(revision, asignacion, revision.status === 'draft'
          ? criterios.filter(criterio => criterio.editionId === asignacion.work.editionId)
          : []),
        trabajo: fichaTrabajo(asignacion.work),
        revisor: participante(asignacion.reviewer),
      }
    }),
  })
}

// GET /trabajos (sin ?vista=recibidos) · Pantalla 3 (Consolidado del comité).
// Trae en un solo pedido cada trabajo con su autor, su dictamen y sus revisiones con notas (include = JOIN).
// El front junta esto con GET /revisiones en un Promise.all y calcula el promedio con buildConsolidation.
export async function trabajos_revisiones(req, res) {
  const trabajos = await Trabajo.findAll({
    order: [['code', 'ASC']],
    include: [...datosTrabajo, 'decision', { association: 'assignments', include: [{ association: 'review', include: ['scores'] }] }],
  })
  return res.json({
    status: 'success',
    data: trabajos.map(trabajo => ({
      ...fichaTrabajo(trabajo),
      autor: participante(trabajo.owner),
      decision: fichaDecision(trabajo.decision),
      revisiones: trabajo.assignments.filter(a => a.review).map(a => fichaRevision(a.review, a)),
    })),
  })
}

// Resumen que ve el autor de un dictamen publicado: promedio, puntaje por criterio y
// comentarios de las evaluaciones enviadas, sin el nombre de los revisores.
function detalleParaAutor(trabajo) {
  const enviadas = trabajo.assignments
    .map(asignacion => asignacion.review)
    .filter(revision => revision?.status === 'submitted')
  const promedios = enviadas.map(revision => notaPonderada(revision.scores)).filter(nota => nota !== null)

  const porCriterio = new Map()
  for (const nota of enviadas.flatMap(revision => revision.scores)) {
    if (nota.score === null) continue
    const actual = porCriterio.get(nota.criterionName) ?? []
    porCriterio.set(nota.criterionName, [...actual, nota.score])
  }
  const media = valores => Math.round(valores.reduce((suma, valor) => suma + valor, 0) * 10 / valores.length) / 10

  return {
    promedio: promedios.length ? media(promedios) : null,
    puntajes: [...porCriterio].map(([criterio, notas]) => ({ criterio, nota: media(notas) })),
    revisiones: enviadas.map(revision => ({
      recomendacion: recomendacionPublica[revision.recommendation],
      comentario: revision.authorComment,
    })),
  }
}

export async function decisiones(req, res) {
  const usuario = res.locals.usuario
  const comite = usuario.rol === 'committee'
  // El autor ve los dictámenes de los trabajos que registró y de aquellos donde es coautora
  const propios = comite ? null : [...(await listarIdsTrabajosDelAutor(usuario.id)).todos]
  const filas = await Decision.findAll({
    order: [['id', 'ASC']],
    where: comite ? undefined : { status: 'published' },
    include: [{
      association: 'work',
      where: comite ? undefined : { id: propios },
      include: comite
        ? datosTrabajo
        : [...datosTrabajo, { association: 'assignments', include: [{ association: 'review', include: ['scores'] }] }],
    }],
  })
  return res.json({
    status: 'success',
    data: filas.map(decision => ({
      ...fichaDecision(decision),
      trabajo: fichaTrabajo(decision.work),
      ...(comite ? {} : { detalle: detalleParaAutor(decision.work) }),
    })),
  })
}

// GET /trabajos/:trabajoId/revisiones · Consolidado calculado en el back con notaPonderada.
// El front actual no lo usa (calcula el promedio con GET /revisiones + GET /trabajos).
export async function consolidado(req, res) {
  const { trabajoId } = req.params
  if (!idValido(trabajoId)) return error(res, 400, 'El ID del trabajo no es válido.')
  const trabajo = await Trabajo.findByPk(trabajoId, {
    include: [
      'decision',
      { association: 'assignments', include: ['reviewer', { association: 'review', include: ['scores'] }] },
    ],
  })
  if (!trabajo) return error(res, 404, 'El trabajo no existe.')

  const filas = trabajo.assignments.map(({ review: revision, reviewer: revisor }) => {
    const enviada = revision?.status === 'submitted'
    return {
      revisionId: revision?.id ?? null,
      revisor: revisor.fullName,
      estado: enviada ? 'enviada' : 'borrador',
      recomendacion: enviada ? recomendacionPublica[revision.recommendation] : null,
      notaPonderada: enviada ? notaPonderada(revision.scores) : null,
      comentarioAutor: enviada ? revision.authorComment : '',
      comentarioComite: enviada ? revision.committeeComment : '',
    }
  })
  const notas = filas.map(fila => fila.notaPonderada).filter(nota => nota !== null)
  return res.json({
    status: 'success',
    data: {
      trabajo: { id: trabajo.id, codigo: trabajo.code, titulo: trabajo.title },
      revisiones: filas,
      resumen: {
        total: filas.length,
        enviadas: filas.filter(fila => fila.estado === 'enviada').length,
        promedioGeneral: notas.length ? Math.round(notas.reduce((a, b) => a + b, 0) * 10 / notas.length) / 10 : null,
        recomiendanAceptar: filas.filter(fila => fila.recomendacion === 'aceptar').length,
      },
      decision: fichaDecision(trabajo.decision),
    },
  })
}

// Valida un criterio del body: criterioId entero positivo, puntaje vacío o entero de 0 a 20,
// y comentario vacío o texto. Se usa con criterios.every(criterioValido).
function criterioValido(criterio) {
  return criterio && Number.isInteger(criterio.criterioId) && criterio.criterioId > 0 &&
    (criterio.puntaje == null || (Number.isInteger(criterio.puntaje) && criterio.puntaje >= 0 && criterio.puntaje <= 20)) &&
    (criterio.comentario == null || typeof criterio.comentario === 'string')
}

// PUT /revisiones/:id · Pantalla 2: botones "Guardar borrador" y "Enviar recomendación".
// Es la función más importante de la HU5. Orden:
//   1. Validar sin tocar la base (id, formato del body, criterios repetidos) → 400.
//   2. Abrir una transacción (todo o nada) y bloquear la revisión con LOCK.UPDATE.
//   3. Comprobar que sea del revisor (404) y que no esté enviada (409).
//   4. Validar los criterios contra el catálogo de la edición y, si es enviar, que todo esté completo.
//   5. Guardar: update de la revisión, destroy de las notas viejas y bulkCreate de las nuevas.
export async function guardarRevision(req, res) {
  const { id } = req.params
  if (!idValido(id)) return error(res, 400, 'El ID de la revisión no es válido.')
  const {
    estado = 'borrador',
    recomendacion = '',
    comentarioAutor = '',
    comentarioComite = '',
    criterios = [],
  } = req.body ?? {}

  // Validación del formato del body. Se hace en el back aunque el front ya valide,
  // porque el front se puede saltar (Postman, consola).
  if (!['borrador', 'enviada'].includes(estado) ||
      (recomendacion !== '' && !recomendaciones.has(recomendacion)) ||
      typeof comentarioAutor !== 'string' || typeof comentarioComite !== 'string' ||
      !Array.isArray(criterios) || !criterios.every(criterioValido)) {
    return error(res, 400, 'Los datos de la revisión no son válidos.')
  }
  // [Parte de Anthony] Criterios repetidos. El Set guarda solo valores únicos:
  // ids [1, 2, 2, 4] → Set {1, 2, 4} → size 3 ≠ length 4 → hay un repetido → 400.
  // Sin esto, un criterio contaría dos veces en el promedio ponderado.
  // Va antes de la transacción porque no necesita la base.
  const ids = new Set(criterios.map(criterio => criterio.criterioId))
  if (ids.size !== criterios.length) return error(res, 400, 'No repitas criterios en la evaluación.')

  const enviada = estado === 'enviada'
  const usuario = res.locals.usuario
  // Transacción: el update, el destroy y el bulkCreate se guardan juntos o ninguno.
  // Si la función termina bien → COMMIT; si lanza un error → ROLLBACK (la base queda como antes).
  // Cada consulta recibe { transaction } para formar parte de ella.
  const resultado = await sequelize.transaction(async transaction => {
    // LOCK.UPDATE = SELECT ... FOR UPDATE: bloquea la fila de la revisión hasta que termine la
    // transacción. Si llegan dos pedidos a la vez (doble clic, dos pestañas), el segundo espera;
    // cuando entra ve status 'submitted' y recibe 409. Así no se pisan.
    const revision = await Revision.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
    if (!revision) return { codigo: 404, mensaje: 'La revisión no existe.' }
    const asignacion = await AsignacionRevision.findByPk(revision.assignmentId, { transaction, include: ['work'] })
    // Si la revisión es de otro revisor se responde 404 (no 403) para no revelar que existe.
    // Estos return van antes de cualquier cambio, por eso el commit no guarda nada.
    if (asignacion.reviewerId !== usuario.id) return { codigo: 404, mensaje: 'La revisión no existe.' }
    if (revision.status === 'submitted') return { codigo: 409, mensaje: 'La evaluación ya fue enviada y no admite cambios.' }

    // Criterios de la edición del trabajo. LOCK.SHARE (SELECT ... FOR SHARE): otros pueden leerlos,
    // pero nadie puede cambiar su peso mientras se guardan las notas.
    const criteriosEdicion = await Criterio.findAll({
      where: { editionId: asignacion.work.editionId },
      transaction,
      lock: transaction.LOCK.SHARE,
    })
    // Catálogo: Map id → criterio (1 → Originalidad 25, 2 → Rigor 30...). Busca directo por id.
    const catalogo = new Map(criteriosEdicion.map(criterio => [criterio.id, criterio]))
    // [Parte de Anthony] catalogo.has(id) responde si el criterio existe en la edición.
    // Con some(...) basta que uno no exista (por ejemplo, de otra edición) para responder 400.
    if (criterios.some(criterio => !catalogo.has(criterio.criterioId))) {
      return { codigo: 400, mensaje: 'Usa los criterios de la edición del trabajo.' }
    }
    // Solo al enviar (enviada &&): deben venir TODOS los criterios de la edición, cada uno con
    // puntaje y comentario, más la recomendación y el comentario al autor. El borrador puede ir incompleto.
    // trim() hace que un texto de solo espacios cuente como vacío; ?. evita error si es null.
    if (enviada && (!catalogo.size || ids.size !== catalogo.size || !recomendacion ||
        !comentarioAutor.trim() || criterios.some(criterio => criterio.puntaje == null || !criterio.comentario?.trim()))) {
      return {
        codigo: 400,
        mensaje: 'Para enviar, califica y comenta todos los criterios, elige una recomendación y escribe el comentario al autor.',
      }
    }

    await revision.update({
      status: enviada ? 'submitted' : 'draft',
      recommendation: recomendaciones.get(recomendacion) ?? null,
      authorComment: comentarioAutor,
      committeeComment: comentarioComite,
      submittedAt: enviada ? new Date() : null,
    }, { transaction })
    // Reemplazar las notas: destroy borra las viejas y bulkCreate inserta todas las nuevas en una
    // sola consulta. Si bulkCreate falla, el rollback también deshace el destroy.
    await RevisionCriterio.destroy({ where: { reviewId: revision.id }, transaction })
    const notas = await RevisionCriterio.bulkCreate(criterios.map(criterio => {
      // catalogo.get devuelve el criterio completo (has solo responde sí o no).
      const vigente = catalogo.get(criterio.criterioId)
      // [Parte de Anthony] Objeto de cada nota = una fila de revision_criterios.
      // El nombre y el peso se COPIAN del catálogo (no del front): si mañana el comité cambia
      // un peso, las evaluaciones antiguas se siguen calculando con el peso de ese día.
      // ?? null permite borradores sin puntaje (y conserva un 0, a diferencia de ||).
      return {
        reviewId: revision.id,
        criterionId: vigente.id,
        criterionName: vigente.name,
        criterionWeight: vigente.weight,
        score: criterio.puntaje ?? null,
        comment: criterio.comentario ?? '',
      }
    }), { transaction, validate: true }) // validate: true revisa las reglas del model en cada fila
    revision.scores = notas
    return { data: fichaRevision(revision, asignacion) }
  })
  // La transacción devuelve { codigo, mensaje } si hubo un error de negocio, o { data } si guardó.
  if (resultado.codigo) return error(res, resultado.codigo, resultado.mensaje)
  return res.json({ status: 'success', data: resultado.data })
}

// PUT /decisiones/:trabajoId · Pantalla 4: "Guardar sin publicar" y "Publicar decisión" (solo comité).
// Diferencias con guardarRevision: bloquea el TRABAJO (no la revisión), puede crear (201) o
// actualizar (200) y no tiene criterios ni bulkCreate.
export async function guardarDecision(req, res) {
  const { trabajoId } = req.params
  if (!idValido(trabajoId)) return error(res, 400, 'El ID del trabajo no es válido.')
  const { resultado, retroalimentacion = '', estado = 'borrador' } = req.body ?? {}
  if (!resultados.has(resultado) || !['borrador', 'publicada'].includes(estado) || typeof retroalimentacion !== 'string') {
    return error(res, 400, 'Los datos del dictamen no son válidos.')
  }

  const publicada = estado === 'publicada'
  const guardado = await sequelize.transaction(async transaction => {
    // LOCK.UPDATE sobre el trabajo: dos miembros del comité no pueden publicar a la vez.
    const trabajo = await Trabajo.findByPk(trabajoId, { transaction, lock: transaction.LOCK.UPDATE })
    if (!trabajo) return { codigo: 404, mensaje: 'El trabajo no existe.' }
    const existente = await Decision.findOne({ where: { workId: trabajo.id }, transaction })
    if (existente?.status === 'published') return { codigo: 409, mensaje: 'La decisión ya fue publicada.' }

    const datos = {
      workId: trabajo.id,
      result: resultados.get(resultado),
      feedback: retroalimentacion,
      status: publicada ? 'published' : 'draft',
      publishedAt: publicada ? new Date() : null,
    }
    // Si ya hay dictamen se actualiza (200); si no, se crea (201). Por eso el método es PUT.
    const decision = existente
      ? await existente.update(datos, { transaction })
      : await Decision.create(datos, { transaction })
    // Al publicar, el trabajo cambia de estado en la misma transacción: si esto falla,
    // tampoco se guarda el dictamen.
    if (publicada) {
      await trabajo.update({ status: resultado === 'aceptar' ? 'accepted' : 'rejected' }, { transaction })
    }
    return { codigo: existente ? 200 : 201, data: fichaDecision(decision) }
  })
  if (guardado.mensaje) return error(res, guardado.codigo, guardado.mensaje)
  return res.status(guardado.codigo).json({ status: 'success', data: guardado.data })
}
