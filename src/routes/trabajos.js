import { Router } from 'express'
import { autenticar, permitirRoles } from '../middleware/autenticacion.js'
import {
  crearAsignacionesTrabajo,
  obtenerHistorialAsignacionesTrabajo,
  obtenerTrabajosRecibidos,
} from '../controllers/AsignacionRevisionController.js'
import { trabajos_revisiones } from '../controllers/RevisionBDController.js'
import { actualizarTrabajo, crearTrabajo, guardarVersionFinal, listarMisTrabajos, opciones, verTrabajo } from '../controllers/TrabajoAutorController.js'

const router = Router()
const comite = permitirRoles('committee')
const autor = permitirRoles('author', 'both')

// Ruta compartida con la Historia 4: con ?vista=recibidos va a su función;
// sin eso entra a trabajos_revisiones (Pantalla 3 de la HU5, consolidado del comité).
router.get('/trabajos', autenticar, comite, (req, res, next) => {
  if (req.query.vista === 'recibidos') return obtenerTrabajosRecibidos(req, res, next)
  return trabajos_revisiones(req, res)
})
router.get('/trabajos/ediciones', autenticar, autor, opciones)
router.get('/trabajos/mios', autenticar, autor, listarMisTrabajos)
router.post('/trabajos', autenticar, autor, crearTrabajo)
router.get('/trabajos/:trabajoId', autenticar, autor, verTrabajo)
router.put('/trabajos/:trabajoId', autenticar, autor, actualizarTrabajo)
router.put('/trabajos/:trabajoId/version_final', autenticar, autor, guardarVersionFinal)
router.get('/trabajos/:trabajoId/historial_asignaciones', autenticar, comite, obtenerHistorialAsignacionesTrabajo)
router.post('/trabajos/:trabajoId/asignaciones_revision', autenticar, comite, crearAsignacionesTrabajo)

export default router
