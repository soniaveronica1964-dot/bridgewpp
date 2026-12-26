(() => {
  function calculateDeposit(previousAmount, balance, newBonus) {
    if (typeof previousAmount !== "number" || !Number.isFinite(previousAmount) ||
      previousAmount < 0 || typeof newBonus !== "number" ||
      !Number.isFinite(newBonus) || newBonus < 0 ||
      (previousAmount > 0 &&
        (typeof balance !== "number" || !Number.isFinite(balance) || balance < 0))) {
      throw new TypeError("Los importes del bono acumulado no son válidos.");
    }
    const effectiveAmount = previousAmount > 0 && balance < previousAmount
      ? 0
      : previousAmount;
    const roundedNewBonus = Math.round(newBonus * 100) / 100;
    const nextAmount = Math.round((effectiveAmount + roundedNewBonus) * 100) / 100;
    return {
      effectiveAmount,
      nextAmount,
      shouldConfirm: effectiveAmount > 0 && roundedNewBonus > 0
    };
  }

  const api = Object.freeze({ calculateDeposit });
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    globalThis.BridgeWppBonusAccumulation = api;
  }
})();
