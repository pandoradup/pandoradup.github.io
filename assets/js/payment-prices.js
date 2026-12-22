// Compatibility only for previously cached storefront/checkout scripts.
window.PaymentPrices = (() => {
  const creditMethod = "Tarjeta de crédito";
  const cardMoney = new Intl.NumberFormat("es-AR", {
    style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 2
  });
  const cardPrice = basePrice => Number(basePrice);
  const priceMarkup = (basePrice, formatBase) => formatBase(basePrice);
  return { cardPrice, cardMoney, creditMethod, priceMarkup };
})();
