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
  clinicalWarnings,
  billsBasicInsurance,
  insuranceForInvoice,
  patientsWithActivitySince,
  type PatientInput,
} from "./service";
