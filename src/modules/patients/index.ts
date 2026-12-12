// Módulo PACIENTES — punto de entrada público. Fuera del módulo solo se importa desde aquí.
// Tablas propias: Patient, Anamnesis.
export {
  patientInput,
  listPatients,
  getPatient,
  createPatient,
  updatePatient,
  addAnamnesis,
  listAnamneses,
  assertPatient,
  billsBasicInsurance,
  insuranceForInvoice,
  patientsWithActivitySince,
  type PatientInput,
} from "./service";
