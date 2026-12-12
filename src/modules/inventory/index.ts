// Módulo STOCK — punto de entrada público.
// Tablas propias: Product, Lot, StockMovement.
export {
  EXPIRY_WARNING_DAYS,
  listStock,
  usableLots,
  createProduct,
  receiveLot,
  adjustLot,
  consumeForInjection,
  lotRecall,
  lotProductId,
} from "./service";
