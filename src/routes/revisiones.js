import { Router } from 'express'
import { autenticar, permitirRoles } from '../middleware/autenticacion.js'
import {
  consolidado,
  decisiones,
  guardarDecision,
  guardarRevision,
  revisiones,
} from '../controllers/RevisionBDController.js'

// Rutas de la HU5. Cada ruta pasa primero por autenticar (401 si no hay sesión; deja
// res.locals.usuario = { id, rol }) y luego por permitirRoles (403 si el rol no puede).
const router = Router()
const revisar = permitirRoles('reviewer', 'both')
const comite = permitirRoles('committee')

// Pantallas 2 y 3: el revisor ve sus revisiones y el comité todas.
router.get('/revisiones', autenticar, permitirRoles('reviewer', 'both', 'committee'), revisiones)
router.get('/decisiones', autenticar, permitirRoles('author', 'both', 'committee'), decisiones)
router.get('/trabajos/:trabajoId/revisiones', autenticar, comite, consolidado)
// Pantalla 2: guardar borrador o enviar la evaluación (:id = id de la revisión).
router.put('/revisiones/:id', autenticar, revisar, guardarRevision)
// Pantalla 4: guardar o publicar el dictamen del trabajo.
router.put('/decisiones/:trabajoId', autenticar, comite, guardarDecision)

export default router
