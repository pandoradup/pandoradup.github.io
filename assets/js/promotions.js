(function () {
  function parse(value) {
    try {
      const parsed = JSON.parse(value || "[]");
      return Array.isArray(parsed) ? parsed.filter(promotion =>
        promotion && typeof promotion === "object" && promotion.id != null &&
        typeof promotion.name === "string" && Array.isArray(promotion.requirements) &&
        promotion.requirements.length > 0 && promotion.requirements.every(requirement =>
          requirement && ["product", "category", "product_type"].includes(requirement.matcher) &&
          ["string", "number"].includes(typeof requirement.value) &&
          Number.isInteger(Number(requirement.quantity)) && Number(requirement.quantity) > 0
        ) && (promotion.type === "gift" ? typeof promotion.gift === "string" :
          Number.isFinite(Number(promotion.price)) && Number(promotion.price) >= 0)
      ) : [];
    } catch {
      return [];
    }
  }

  function isActive(promotion, now = new Date()) {
    if (!promotion.active) return false;
    if (promotion.startsAt && new Date(promotion.startsAt) > now) return false;
    if (promotion.endsAt && new Date(`${promotion.endsAt}T23:59:59`) < now) return false;
    return true;
  }

  function matches(product, requirement) {
    if (requirement.matcher === "product") return String(product.id) === String(requirement.value);
    if (requirement.matcher === "category") return product.category === requirement.value;
    if (requirement.matcher === "product_type") return product.product_type === requirement.value;
    return false;
  }

  // Check whether a complete promotion can be assembled from distinct available units.
  // Flow allocation allows overlapping requirements without counting a unit twice.
  function hasStock(promotion, products, availableStock = product => product.available_stock ?? product.stock) {
    const requirements = promotion.requirements || [];
    if (!requirements.length) return false;
    const quantities = requirements.map(requirement => Number(requirement.quantity));
    if (quantities.some(quantity => !Number.isSafeInteger(quantity) || quantity <= 0)) return false;
    const required = quantities.reduce((sum, quantity) => sum + quantity, 0);
    if (!Number.isSafeInteger(required)) return false;
    const inventory = products
      .filter(product => product.published !== false)
      .map(product => ({ product, stock: Math.min(required, Math.max(0, Math.floor(Number(availableStock(product)) || 0))) }))
      .filter(item => item.stock > 0);
    if (inventory.reduce((sum, item) => sum + item.stock, 0) < required) return false;

    // Source -> requirements -> matching products -> sink.
    const firstProduct = 1 + requirements.length;
    const sink = firstProduct + inventory.length;
    const edges = Array.from({ length: sink + 1 }, () => []);
    function connect(from, to, capacity) {
      edges[from].push({ to, capacity, reverse: edges[to].length });
      edges[to].push({ to: from, capacity: 0, reverse: edges[from].length - 1 });
    }
    requirements.forEach((requirement, index) => {
      connect(0, index + 1, quantities[index]);
      inventory.forEach(({ product, stock }, productIndex) => {
        if (matches(product, requirement)) connect(index + 1, firstProduct + productIndex, Math.min(quantities[index], stock));
      });
    });
    inventory.forEach(({ stock }, index) => connect(firstProduct + index, sink, stock));

    let allocated = 0;
    while (allocated < required) {
      const previous = Array(edges.length).fill(null);
      previous[0] = { from: -1 };
      const queue = [0];
      for (let i = 0; i < queue.length && !previous[sink]; i++) {
        for (const edge of edges[queue[i]]) {
          if (edge.capacity <= 0 || previous[edge.to]) continue;
          previous[edge.to] = { from: queue[i], edge };
          queue.push(edge.to);
        }
      }
      if (!previous[sink]) return false;
      let amount = required - allocated;
      for (let at = sink; at !== 0; at = previous[at].from) amount = Math.min(amount, previous[at].edge.capacity);
      for (let at = sink; at !== 0; at = previous[at].from) {
        const { edge } = previous[at];
        edge.capacity -= amount;
        edges[at][edge.reverse].capacity += amount;
      }
      allocated += amount;
    }
    return true;
  }

  function allocate(promotion, state, productList) {
    const next = [...state];
    const allocated = [];
    let regularAmount = 0;
    const requirements = [...(promotion.requirements || [])]
      .sort((a, b) => ({ product: 0, product_type: 1, category: 2 }[a.matcher] -
        ({ product: 0, product_type: 1, category: 2 }[b.matcher])));

    for (const requirement of requirements) {
      let needed = Number(requirement.quantity) || 0;
      if (needed <= 0) return null;
      const eligible = productList
        .map((product, index) => ({ product, index }))
        .filter(({ product, index }) => next[index] > 0 && matches(product, requirement))
        .sort((a, b) => Number(b.product.price) - Number(a.product.price) || a.product.id - b.product.id);

      for (const { product, index } of eligible) {
        const used = Math.min(needed, next[index]);
        if (!used) continue;
        next[index] -= used;
        needed -= used;
        regularAmount += Number(product.price) * used;
        allocated.push({ productId: product.id, quantity: used });
        if (!needed) break;
      }
      if (needed > 0) return null;
    }

    const isGift = promotion.type === "gift";
    const promotionalAmount = isGift ? regularAmount : Number(promotion.price);
    const saving = regularAmount - promotionalAmount;
    if (!isGift && saving <= 0) return null;
    return { next, allocated, regularAmount, promotionalAmount, saving, gift: isGift ? promotion.gift : null };
  }

  function calculate(cart, products, promotions) {
    const productMap = new Map(products.map(product => [String(product.id), product]));
    const counts = new Map();
    cart.forEach(item => counts.set(String(item.id), (counts.get(String(item.id)) || 0) + 1));
    const productList = [...counts.keys()].map(id => productMap.get(id) || cart.find(item => String(item.id) === id));
    const initialState = productList.map(product => counts.get(String(product.id)) || 0);
    const applicable = promotions.filter(promotion => isActive(promotion) && promotion.requirements?.length);
    const combinable = applicable.filter(promotion => !promotion.exclusive);
    const isBetter = (candidate, current) =>
      candidate.discount > current.discount ||
      (candidate.discount === current.discount && candidate.priority > current.priority) ||
      (candidate.discount === current.discount && candidate.priority === current.priority &&
        candidate.applications.length > current.applications.length) ||
      (candidate.discount === current.discount && candidate.priority === current.priority &&
        candidate.applications.length === current.applications.length &&
        candidate.exclusive && !current.exclusive);
    const memo = new Map();

    function best(state) {
      const key = state.join(",");
      if (memo.has(key)) return memo.get(key);
      let result = { discount: 0, priority: 0, applications: [] };
      for (const promotion of combinable) {
        const allocation = allocate(promotion, state, productList);
        if (!allocation) continue;
        const tail = best(allocation.next);
        const candidate = {
          discount: allocation.saving + tail.discount,
          priority: (Number(promotion.priority) || 0) + tail.priority,
          applications: [{
            id: promotion.id,
            name: promotion.name,
            regularAmount: allocation.regularAmount,
            promotionalAmount: allocation.promotionalAmount,
            saving: allocation.saving,
            gift: allocation.gift,
            allocated: allocation.allocated
          }, ...tail.applications]
        };
        if (isBetter(candidate, result)) {
          result = candidate;
        }
      }
      memo.set(key, result);
      return result;
    }

    let plan = best(initialState);
    for (const promotion of applicable.filter(item => item.exclusive)) {
      const allocation = allocate(promotion, initialState, productList);
      if (!allocation) continue;
      const exclusivePlan = {
        discount: allocation.saving,
        priority: Number(promotion.priority) || 0,
        exclusive: true,
        applications: [{
          id: promotion.id,
          name: promotion.name,
          regularAmount: allocation.regularAmount,
          promotionalAmount: allocation.promotionalAmount,
          saving: allocation.saving,
          gift: allocation.gift,
          allocated: allocation.allocated
        }]
      };
      if (isBetter(exclusivePlan, plan)) plan = exclusivePlan;
    }
    const grouped = Object.values(plan.applications.reduce((groups, application) => {
      const key = String(application.id);
      if (!groups[key]) groups[key] = { ...application, applications: 0, regularAmount: 0, promotionalAmount: 0, saving: 0, allocated: [] };
      groups[key].applications += 1;
      groups[key].regularAmount += application.regularAmount;
      groups[key].promotionalAmount += application.promotionalAmount;
      groups[key].saving += application.saving;
      groups[key].allocated.push(...application.allocated);
      return groups;
    }, {}));
    const subtotal = cart.reduce((sum, item) => sum + Number(item.price), 0);
    return { subtotal, discount: plan.discount, total: subtotal - plan.discount, applications: grouped };
  }

  window.PromotionEngine = { parse, calculate, isActive, hasStock };
})();
