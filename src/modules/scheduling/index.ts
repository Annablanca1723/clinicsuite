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
  setAppointmentStatus,
  completeAppointment,
  patientsWithActivitySince,
} from "./service";
