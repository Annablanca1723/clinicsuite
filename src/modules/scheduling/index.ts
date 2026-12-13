// Módulo AGENDA — punto de entrada público.
// Tablas propias: Appointment, Service, Room.
// Publica: appointment.completed.
export {
  appointmentInput,
  listAppointments,
  listPatientAppointments,
  listResources,
  assertAppointment,
  createAppointment,
  moveAppointment,
  checkAppointmentTime,
  AGENDA_OPENS_MIN,
  AGENDA_CLOSES_MIN,
  setAppointmentStatus,
  completeAppointment,
  patientsWithActivitySince,
} from "./service";
