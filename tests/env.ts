process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgresql://clinicsuite:clinicsuite@localhost:5432/clinicsuite_test";
process.env.CLINICAL_DATA_KEY ??= Buffer.alloc(32, 7).toString("base64");
import "@/modules/wiring";
