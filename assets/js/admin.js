import {
  createSupabaseClient,
  isSupabaseConfigured
} from "./supabase-client.js";

const $ = selector => document.querySelector(selector);
const money = value => new Intl.NumberFormat("es-AR", {
  style: "currency",
  currency: "ARS",
  maximumFractionDigits: 0
}).format(value || 0);

const orderTotal = order => new Intl.NumberFormat("es-AR", {
  style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 2
}).format(Number(order.total) || 0);

let supabase;
let products = [];
let orders = [];
let categories = [];
let promotions = [];
let promotionRequirementsDirty = false;
const editedImages = new WeakMap();
let galleryItems = [];
let galleryEditQueue = [];
let cropState = null;
const PRODUCT_SIZES = window.PRODUCT_SIZES;

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#039;"
})[character]);

function message(selector, text, error = false) {
  const element = $(selector);
  element.textContent = text;
  element.classList.toggle("error", error);
}

function showLogin() {
  document.body.removeAttribute("data-admin-authenticated");
  $("[data-login-view]").classList.remove("hidden");
  $("[data-dashboard]").classList.add("hidden");
}

function showDashboard(email) {
  $("[data-login-view]").classList.add("hidden");
  $("[data-dashboard]").classList.remove("hidden");
  $("[data-admin-email]").textContent = email;
  document.body.setAttribute("data-admin-authenticated", "");
}

function renderProducts() {
  const list = $("[data-product-list]");
  const sortedProducts = [...products].sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), "es-AR", { sensitivity: "base", numeric: true })
  );
  list.innerHTML = sortedProducts.map(product => {
    const stock = getAdminAvailableStock(product);
    const status = !product.published
      ? { className: "unpublished", label: "No publicado" }
      : stock === 0
        ? { className: "out-of-stock", label: "Sin stock" }
        : { className: "", label: "Publicado" };
    return `
    <article class="admin-product">
      <img src="${escapeHtml(product.image_url)}" alt="" loading="lazy" decoding="async">
      <div>
        <h3>${escapeHtml(product.name)}</h3>
        <p>${escapeHtml(product.category)} · ${money(product.price)} · Stock: ${stock}${product.product_type === "composite" ? " calculado" : ""}</p>
      </div>
      <span class="status ${status.className}">${status.label}</span>
      <button type="button" data-edit-product="${product.id}">EDITAR</button>
    </article>
  `}).join("");
  $("[data-products-empty]").classList.toggle("hidden", products.length > 0);
  $("[data-metric-published]").textContent = products.filter(product => product.published).length;
  $("[data-metric-empty]").textContent = products.filter(product => getAdminAvailableStock(product) === 0).length;
  $("[data-metric-stock]").textContent = products
    .filter(product => product.product_type !== "composite")
    .reduce((total, product) => total + getAdminAvailableStock(product), 0);
}

function normalizedSizeStock(product = {}) {
  product = product || {};
  const saved = product.size_stock || {};
  const available = product.available_size_stock || {};
  return PRODUCT_SIZES.reduce((result, size) => {
    result[size] = Math.max(0, Number(saved?.[size] ?? available?.[size]) || 0);
    return result;
  }, {});
}

function sizeStockTotal(product = {}) {
  product = product || {};
  return Object.values(normalizedSizeStock(product)).reduce((total, value) => total + value, 0);
}

function isBraceletCategory(value = "") {
  const category = categories.find(item => String(item.id) === String(value));
  const text = `${value} ${category?.name || ""}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return /brazalet|pulsera/.test(text);
}

function usesSizeStock(product = {}) {
  product = product || {};
  return product.product_type === "base" || isBraceletCategory(product.category);
}

function collectSizeStock(form) {
  return PRODUCT_SIZES.reduce((result, size) => {
    result[size] = Math.max(0, Number(form.elements[`size_stock_${size}`]?.value) || 0);
    return result;
  }, {});
}

function fillSizeStockFields(product = {}) {
  product = product || {};
  const values = normalizedSizeStock(product);
  $("[data-size-stock-fields]").innerHTML = PRODUCT_SIZES.map(size =>
    `<label>${size}<input name="size_stock_${size}" type="number" min="0" step="1" value="${values[size]}"></label>`
  ).join("");
}

function isMissingSizeStockColumn(error) {
  return /size_stock/i.test(error?.message || "") && /schema cache|column/i.test(error?.message || "");
}

async function saveProductRecord(record, id = "", options = {}) {
  const runSave = payload => {
    const query = id
      ? supabase.from("products").update(payload).eq("id", Number(id))
      : supabase.from("products").insert(payload);
    return query.select("id").single();
  };
  let result = await runSave(record);
  if (result.error && isMissingSizeStockColumn(result.error)) {
    if (options.requireSizeStock) {
      return {
        data: null,
        error: new Error("Para guardar stock por talle primero ejecutá el SQL de stock en Supabase. Si no, Supabase no tiene creada la columna size_stock.")
      };
    }
    const fallbackRecord = { ...record };
    delete fallbackRecord.size_stock;
    result = await runSave(fallbackRecord);
  }
  return result;
}

function getAdminAvailableStock(product) {
  product = product || {};
  if (product.product_type !== "composite") return usesSizeStock(product) ? sizeStockTotal(product) : Number(product.stock) || 0;
  if (!product.components?.length) return 0;
  return Math.min(...product.components.map(component => {
    const physicalProduct = products.find(item => item.id === component.component_product_id);
    const availableUnits = usesSizeStock(physicalProduct)
      ? sizeStockTotal(physicalProduct)
      : Number(physicalProduct?.stock) || 0;
    return Math.floor(availableUnits / component.quantity);
  }));
}

function orderWhatsAppMessage(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  const products = items.map(item =>
    `• ${item.name}${item.size ? ` · Talle ${item.size}` : ""} × ${Number(item.quantity) || 1}`
  ).join("\n");
  const address = order.address
    ? `\nDirección: ${order.address}${order.city ? `, ${order.city}` : ""}${order.postal_code ? ` (CP ${order.postal_code})` : ""}`
    : "";
  return `¡Hola, ${order.customer_name}! 😊 Somos Pandora DUP.

Recibimos tu pedido y vamos a preparar tu paquete con lo que elegiste:
${products}

Número de pedido: ${order.order_number}
Total de tu compra: ${orderTotal(order)}
Modalidad de entrega: ${order.delivery_method}${address}${order.address ? "\nEl costo del envío se coordina por separado." : ""}

¡Gracias por tu compra! Coordinamos por acá los detalles del pago y la entrega. 💕`;
}

function orderWhatsAppUrl(order, desktop = window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
  let phone = String(order.phone || "").replace(/\D/g, "").replace(/^00/, "");
  // Local Argentine mobile numbers need the country and mobile prefixes.
  if (/^\d{10}$/.test(phone)) phone = `549${phone}`;
  else if (/^54\d{10}$/.test(phone)) phone = `549${phone.slice(2)}`;
  const url = new URL(desktop ? "https://web.whatsapp.com/send" : `https://wa.me/${phone}`);
  if (desktop) url.searchParams.set("phone", phone);
  url.searchParams.set("text", orderWhatsAppMessage(order));
  return url.href;
}

function renderOrders() {
  const activeOrders = orders.filter(order => ["pending", "contacted"].includes(order.status));
  const labels = { pending: "Sin contactar", contacted: "Contactado", completed: "Completado" };
  $("[data-order-list]").innerHTML = activeOrders.map(order => {
    const items = Array.isArray(order.items) ? order.items : [];
    return `
      <article class="admin-order">
        <div class="order-top">
          <div>
            <h3>${escapeHtml(order.order_number)} · ${escapeHtml(order.customer_name)}</h3>
            <p>${new Date(order.created_at).toLocaleString("es-AR")}</p>
          </div>
          <span class="order-status ${order.status}">${labels[order.status] || order.status}</span>
        </div>
        <div class="order-details">
          <div><span>Teléfono</span><strong>${escapeHtml(order.phone)}</strong></div>
          <div><span>Pago</span><strong>${escapeHtml(order.payment_method)}</strong></div>
          <div><span>Entrega</span><strong>${escapeHtml(order.delivery_method)}</strong></div>
          <div><span>Total</span><strong>${orderTotal(order)}</strong></div>
          ${order.address ? `<div><span>Dirección</span><strong>${escapeHtml(order.address)}</strong></div>` : ""}
          ${order.notes ? `<div><span>Observaciones</span><strong>${escapeHtml(order.notes)}</strong></div>` : ""}
        </div>
        <ul class="order-products">
          ${items.map(item => `<li>${escapeHtml(item.name)}${item.size ? ` · Talle: ${escapeHtml(item.size)}` : ""} × ${Number(item.quantity) || 1}</li>`).join("")}
        </ul>
        <div class="order-actions">
          <a href="${escapeHtml(orderWhatsAppUrl(order))}" target="_blank" rel="noopener">CONTACTAR POR WHATSAPP ↗</a>
          ${order.status === "pending"
            ? `<button class="primary-order-action" type="button" data-order-status="contacted" data-order-id="${order.id}">MARCAR CONTACTADO</button>`
            : ""}
          <button type="button" data-order-status="completed" data-order-id="${order.id}">MARCAR COMPLETADO</button>
          <button class="danger-action" type="button" data-order-status="cancelled" data-order-id="${order.id}">CANCELAR PEDIDO</button>
        </div>
      </article>
    `;
  }).join("");
  $("[data-orders-empty]").classList.toggle("hidden", activeOrders.length > 0);
  $("[data-metric-pending]").textContent = orders.filter(order => order.status === "pending").length;
  $("[data-metric-contacted]").textContent = orders.filter(order => order.status === "contacted").length;
  $("[data-metric-completed]").textContent = orders.filter(order => order.status === "completed").length;
}

async function loadOrders() {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  orders = data;
  renderOrders();
}

async function loadProducts() {
  const [{ data, error }, { data: componentRows, error: componentsError }] = await Promise.all([
    supabase
    .from("products")
    .select("*")
    .order("sort_order")
    .order("id"),
    supabase.from("product_components").select("*")
  ]);
  if (error) throw error;
  if (componentsError) throw componentsError;
  products = (data || []).map(product => ({
    ...product,
    components: (componentRows || []).filter(row => row.composite_product_id === product.id)
  }));
  renderProducts();
}

function renderCategories() {
  const select = $("[data-product-form]").elements.category;
  select.innerHTML = categories.map(category =>
    `<option value="${escapeHtml(category.id)}">${escapeHtml(category.name)}</option>`).join("");
}

async function loadCategories() {
  const { data, error } = await supabase.from("categories").select("id,name").order("sort_order");
  if (error) throw error;
  categories = data || [];
  renderCategories();
}

async function loadContent() {
  const { data, error } = await supabase.from("site_content").select("key,value");
  if (error) throw error;
  const forms = [...document.querySelectorAll("[data-content-section-form]")];
  data.forEach(item => {
    const field = forms.map(form => form.elements[item.key]).find(Boolean);
    if (field) {
      field.value = item.value;
    }
    if (item.key === "promotions_config") {
      try {
        const savedPromotions = JSON.parse(item.value);
        promotions = Array.isArray(savedPromotions) ? savedPromotions : [];
      } catch {
        promotions = [];
      }
    }
  });
  document.querySelectorAll(".photo-field").forEach(updatePhotoPreview);
  renderPromotions();
  if (!$("[data-promotion-requirements]").children.length) renderPromotionRequirements();
}

function promotionMatcherOptions(matcher, selectedValue = "") {
  const options = matcher === "product"
    ? products.map(product => ({ value: product.id, label: product.name }))
    : matcher === "category"
      ? categories.map(category => ({ value: category.id, label: category.name }))
      : [
          { value: "base", label: "Brazalete" },
          { value: "charm", label: "Charm" },
          { value: "simple", label: "Otro" },
          { value: "composite", label: "Pulsera" }
        ];
  return options.map(option =>
    `<option value="${escapeHtml(option.value)}" ${String(option.value) === String(selectedValue) ? "selected" : ""}>${escapeHtml(option.label)}</option>`
  ).join("");
}

function addPromotionRequirement(requirement = {}) {
  const matcher = requirement.matcher || "product_type";
  const row = document.createElement("div");
  row.className = "promotion-requirement-row";
  row.innerHTML = `
    <select data-promotion-matcher>
      <option value="product_type" ${matcher === "product_type" ? "selected" : ""}>Tipo de producto</option>
      <option value="category" ${matcher === "category" ? "selected" : ""}>Categoría</option>
      <option value="product" ${matcher === "product" ? "selected" : ""}>Producto específico</option>
    </select>
    <select data-promotion-value required>${promotionMatcherOptions(matcher, requirement.value)}</select>
    <input data-promotion-quantity type="number" min="1" step="1" value="${requirement.quantity || 1}" aria-label="Cantidad necesaria" required>
    <button type="button" data-remove-promotion-requirement aria-label="Quitar requisito">×</button>`;
  $("[data-promotion-requirements]").append(row);
}

function renderPromotionRequirements(requirements = []) {
  $("[data-promotion-requirements]").innerHTML = "";
  (requirements.length ? requirements : [{}]).forEach(addPromotionRequirement);
}

function renderPromotions() {
  $("[data-promotion-list]").innerHTML = promotions.map(promotion => `
    <article class="admin-product">
      <div><h3>${escapeHtml(promotion.name)}</h3><p>${promotion.type === "gift" ? `Regalo: ${escapeHtml(promotion.gift)}` : money(promotion.price)} · ${promotion.requirements.length} requisitos · Prioridad ${promotion.priority || 0}${promotion.exclusive ? " · No combinable" : ""}</p></div>
      <span class="status ${promotion.active ? "" : "draft"}">${promotion.active ? "Activa" : "Inactiva"}</span>
      <div class="category-actions">
        <button type="button" data-edit-promotion="${escapeHtml(promotion.id)}">EDITAR</button>
        <button class="delete-category" type="button" data-delete-promotion="${escapeHtml(promotion.id)}">ELIMINAR</button>
      </div>
    </article>`).join("");
}

function resetPromotionForm() {
  const form = $("[data-promotion-form]");
  clearPendingImage(form.elements.promotion_image);
  form.reset();
  form.elements.id.value = "";
  form.elements.active.checked = true;
  form.elements.exclusive.checked = false;
  form.elements.promotion_image_url.value = "";
  $("[data-promotion-image-preview]").innerHTML = "";
  promotionRequirementsDirty = false;
  updatePromotionTypeFields();
  $("[data-promotion-form-title]").textContent = "Promociones automáticas";
  $("[data-cancel-promotion]").classList.add("hidden");
  renderPromotionRequirements();
}

function updatePromotionTypeFields() {
  const form = $("[data-promotion-form]");
  const isGift = form.elements.promotion_type.value === "gift";
  $("[data-promotion-price-field]").classList.toggle("hidden", isGift);
  $("[data-promotion-gift-field]").classList.toggle("hidden", !isGift);
  form.elements.price.required = !isGift;
  form.elements.gift.required = isGift;
}

async function persistPromotions(messageText, nextPromotions = promotions) {
  if (imageOptimizationBusy) throw new Error("Esperá a que termine el mantenimiento de imágenes.");
  const previousImages = promotions.map(item => item.image_url).filter(Boolean);
  const { error } = await supabase.from("site_content").upsert({
    key: "promotions_config",
    value: JSON.stringify(nextPromotions),
    updated_at: new Date().toISOString()
  });
  if (error) throw error;
  promotions = nextPromotions;
  localStorage.setItem("pandoraPromotionsUpdatedAt", String(Date.now()));
  renderPromotions();
  message("[data-promotion-message]", messageText);
  await cleanupPreviousImages(previousImages, nextPromotions.map(item => item.image_url).filter(Boolean));
}

function updatePhotoPreview(field) {
  const fileInput = field.querySelector('input[type="file"]');
  const key = fileInput.name.replace(/_file$/, "");
  const url = field.dataset.previewUrl || field.querySelector(`input[name="${key}"]`).value;
  let preview = field.querySelector(".photo-preview");
  if (!preview) {
    preview = document.createElement("div");
    preview.className = "photo-preview";
    preview.style.aspectRatio = String(cropConfig(fileInput).ratio);
    field.prepend(preview);
  }
  preview.style.backgroundImage = url ? `url("${url}")` : "none";
  preview.style.backgroundPosition =
    `${field.querySelector(`[name="${key}_position_x"]`).value}% ${field.querySelector(`[name="${key}_position_y"]`).value}%`;
}

function renderProductPhotoPreviews() {
  const form = $("[data-product-form]");
  const mainUrl = form.elements.image_url.value;

  $("[data-main-image-preview]").innerHTML = mainUrl ? `
    <article class="product-photo-thumbnail">
      <img src="${escapeHtml(mainUrl)}" alt="Foto principal actual">
      <button type="button" data-remove-main-image>ELIMINAR</button>
    </article>` : `<p class="photo-preview-empty">No hay una foto principal guardada.</p>`;
  renderGalleryPreview();
}

function renderGalleryPreview() {
  $("[data-gallery-preview]").innerHTML = galleryItems.length ? galleryItems.map(({ url, file }, index) => `
    <article class="product-photo-thumbnail">
      <img src="${escapeHtml(url)}" alt="Foto adicional ${index + 1}">
      <span class="photo-order-label">${index === 0 ? "SEGUNDA IMAGEN" : `FOTO ${index + 2}`}</span>
      ${file ? `<button type="button" data-readjust-gallery="${index}">AJUSTAR FOTO</button>` : ""}
      <div class="photo-order-actions">
        <button type="button" data-move-gallery-image="${index}" data-direction="-1" ${index === 0 ? "disabled" : ""} aria-label="Mover foto a la izquierda">←</button>
        <button type="button" data-move-gallery-image="${index}" data-direction="1" ${index === galleryItems.length - 1 ? "disabled" : ""} aria-label="Mover foto a la derecha">→</button>
        <button type="button" data-remove-gallery-image="${index}">ELIMINAR</button>
      </div>
    </article>`).join("") : `<p class="photo-preview-empty">No hay fotos adicionales guardadas.</p>`;
}

function destinationFrame(url, type, label) {
  return url ? `<div class="destination-frame ${type}-frame"><img src="${escapeHtml(url)}" alt="Vista previa"><span>${label}</span></div>` : "";
}

function renderPendingUploadPreview(input, file = null) {
  const url = file ? URL.createObjectURL(file) : "";
  if (input.name === "promotion_image") {
    $("[data-promotion-image-preview]").innerHTML = destinationFrame(url || input.form.elements.promotion_image_url.value, "promotion", "ASÍ SE VERÁ EN PROMOCIONES") + (file ? `<button class="adjust-upload-button" type="button" data-readjust-image>AJUSTAR FOTO</button>` : "");
  } else if (input.name === "image" && url) {
    $("[data-main-image-preview]").innerHTML = `<article class="product-photo-thumbnail"><img src="${escapeHtml(url)}" alt="Vista previa de la foto principal"><span class="photo-order-label">ASÍ SE VERÁ</span><button class="adjust-upload-button" type="button" data-readjust-image>AJUSTAR FOTO</button></article>`;
  }
  const photoField = input.closest(".photo-field");
  if (photoField && file) {
    let button = photoField.querySelector("[data-readjust-image]");
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.className = "adjust-upload-button";
      button.dataset.readjustImage = "";
      button.textContent = "AJUSTAR FOTO";
      photoField.querySelector(".photo-preview")?.after(button);
    }
  }
}

function resetGallery(urls = []) {
  for (const item of galleryItems) {
    if (item.file) URL.revokeObjectURL(item.url);
  }
  galleryItems = urls.map(url => ({ url }));
  galleryEditQueue = [];
}

function confirmGalleryPhoto(file, original, index) {
  const item = { file, original, url: URL.createObjectURL(file) };
  if (index === null) galleryItems.push(item);
  else {
    URL.revokeObjectURL(galleryItems[index].url);
    galleryItems[index] = item;
  }
  renderGalleryPreview();
}

function uploadGallery() {
  return Promise.all(galleryItems.map(item => item.file ? uploadImage(item.file) : item.url));
}

function clearPendingImage(input) {
  if (!input) return;
  editedImages.delete(input);
  input.value = "";
  input.closest("label")?.classList.remove("image-ready");
  const photoField = input.closest(".photo-field");
  if (photoField?.dataset.previewUrl) {
    URL.revokeObjectURL(photoField.dataset.previewUrl);
    delete photoField.dataset.previewUrl;
  }
}

function openProduct(product = null) {
  const form = $("[data-product-form]");
  clearPendingImage(form.elements.image);
  clearPendingImage(form.elements.gallery);
  form.reset();
  resetGallery(product?.gallery_urls || []);
  const defaultCategory = categories[0]?.id || form.elements.category.options[0]?.value || "";
  form.elements.id.value = product?.id || "";
  form.elements.name.value = product?.name || "";
  form.elements.category.value = product?.category || defaultCategory;
  form.elements.product_type.value = product?.product_type || "charm";
  form.elements.price.value = product?.price || "";
  form.elements.stock.value = product?.stock ?? 0;
  fillSizeStockFields(product);
  form.elements.image_url.value = product?.image_url || "";

  renderProductPhotoPreviews();
  form.elements.published.checked = product?.published ?? true;
  renderComponentRows(product?.components || []);
  updateProductTypeFields();
  $("[data-product-form-title]").textContent = product ? "Editar producto" : "Nuevo producto";
  $("[data-delete-product]").classList.toggle("hidden", !product);
  message("[data-product-message]", "");
  $("[data-product-modal]").classList.remove("hidden");
}

function openNewProduct() {
  try {
    openProduct();
  } catch (error) {
    alert(`No se pudo abrir el formulario de producto: ${error.message}`);
  }
}


$("[data-main-image-preview]").addEventListener("click", event => {
  if (!event.target.closest("[data-remove-main-image]")) return;
  const form = $("[data-product-form]");
  clearPendingImage(form.elements.image);
  form.elements.image_url.value = "";
  renderProductPhotoPreviews();
});

$("[data-gallery-preview]").addEventListener("click", event => {
  const removeButton = event.target.closest("[data-remove-gallery-image]");
  const moveButton = event.target.closest("[data-move-gallery-image]");
  if (!removeButton && !moveButton) return;

  if (removeButton) {
    const [removed] = galleryItems.splice(Number(removeButton.dataset.removeGalleryImage), 1);
    if (removed.file) URL.revokeObjectURL(removed.url);
  } else {
    const from = Number(moveButton.dataset.moveGalleryImage);
    const to = from + Number(moveButton.dataset.direction);
    if (to < 0 || to >= galleryItems.length) return;
    [galleryItems[from], galleryItems[to]] = [galleryItems[to], galleryItems[from]];
  }
  renderGalleryPreview();
});

function componentOptions(selectedId = "") {
  const currentId = Number($("[data-product-form]").elements.id.value);
  return products
    .filter(product => ["charm", "base"].includes(product.product_type) && product.id !== currentId)
    .map(product => `<option value="${product.id}" ${String(product.id) === String(selectedId) ? "selected" : ""}>
      ${escapeHtml(product.name)} · ${product.product_type === "base" ? "Brazalete" : "Charm"} · Stock ${getAdminAvailableStock(product)}
    </option>`).join("");
}

function addComponentRow(component = {}) {
  const row = document.createElement("div");
  row.className = "component-row";
  row.innerHTML = `
    <select data-component-product required>
      <option value="">Elegí un producto</option>
      ${componentOptions(component.component_product_id)}
    </select>
    <input data-component-quantity type="number" min="1" step="1" value="${component.quantity || 1}" aria-label="Cantidad utilizada" required>
    <button type="button" data-remove-component aria-label="Quitar componente">×</button>`;
  $("[data-component-list]").append(row);
}

function renderComponentRows(components) {
  $("[data-component-list]").innerHTML = "";
  components.forEach(addComponentRow);
}

function updateProductTypeFields() {
  const form = $("[data-product-form]");
  const composite = form.elements.product_type.value === "composite";
  const sized = !composite && (form.elements.product_type.value === "base" || isBraceletCategory(form.elements.category.value));
  $("[data-components-editor]").classList.toggle("hidden", !composite);
  $("[data-product-stock-field]").classList.toggle("hidden", composite || sized);
  $("[data-size-stock-editor]").classList.toggle("hidden", !sized);
  form.elements.stock.required = !composite && !sized;
  if (composite) form.elements.stock.value = 0;
}

function closeProduct() {
  const form = $("[data-product-form]");
  clearPendingImage(form.elements.image);
  clearPendingImage(form.elements.gallery);
  resetGallery();
  $("[data-product-modal]").classList.add("hidden");
}

const IMAGE_MIME_EXTENSIONS = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };
const MAX_UPLOAD_IMAGE_BYTES = 150000;
const IMAGE_CACHE_SECONDS = 604800;

function encodeImage(canvas, type, quality) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (!blob || blob.type !== type) reject(new Error("El navegador no pudo generar " + type));
    else resolve(blob);
  }, type, quality));
}

async function optimizeImage(file, bucket, type = "image/webp") {
  const target = MAX_UPLOAD_IMAGE_BYTES;
  if (file.size <= target && file.type === type) return file;
  const bitmap = await createImageBitmap(file);
  try {
    const maxEdge = bucket === "products" ? 1000 : 1400;
    const minEdge = bucket === "products" ? 650 : 850;
    const originalEdge = Math.max(bitmap.width, bitmap.height);
    const initialEdge = Math.min(maxEdge, originalEdge);
    const floor = Math.min(minEdge, initialEdge);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No se pudo procesar la imagen.");
    let best = file;
    let edge = initialEdge;
    while (true) {
      canvas.width = Math.max(1, Math.round(bitmap.width * edge / originalEdge));
      canvas.height = Math.max(1, Math.round(bitmap.height * edge / originalEdge));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const qualities = type === "image/png" ? [1] : [0.84, 0.78, 0.72, 0.66, 0.60];
      for (const quality of qualities) {
        const result = await encodeImage(canvas, type, quality);
        if (result.size < best.size) best = result;
        if (result.size <= target) return result.size < file.size ? result : file;
      }
      if (edge <= floor) break;
      edge = Math.max(floor, Math.round(edge * 0.88));
    }
    return best;
  } finally {
    bitmap.close();
  }
}

async function uploadImage(file, bucket = "products") {
  if (!IMAGE_MIME_EXTENSIONS[file.type]) throw new Error("Formato de imagen no admitido.");
  let optimized = file;
  try {
    optimized = await optimizeImage(file, bucket);
  } catch (error) {
    // Keep an original only if it already meets the strict upload limit.
    if (file.size > MAX_UPLOAD_IMAGE_BYTES) throw new Error("No se pudo comprimir la imagen a 150 KB. Probá con otra más liviana o reducí su tamaño antes de subirla.");
    console.warn("No se pudo convertir la imagen; se conservará el archivo original liviano.", error);
  }
  if (!optimized || optimized.size <= 0 || optimized.size > MAX_UPLOAD_IMAGE_BYTES) {
    throw new Error("La imagen supera los 150 KB después de comprimirla. Elegí una más liviana o reducí sus dimensiones.");
  }
  const extension = IMAGE_MIME_EXTENSIONS[optimized.type];
  if (!extension) throw new Error("Formato de imagen no admitido.");
  const path = `${crypto.randomUUID()}.${extension}`;
  const { error } = await supabase.storage.from(bucket).upload(path, optimized, {
    cacheControl: String(IMAGE_CACHE_SECONDS),
    contentType: optimized.type,
    upsert: false
  });
  if (error) throw error;
  return supabase.storage.from(bucket).getPublicUrl(path).data.publicUrl;
}

// Back up every original locally before enabling any in-place replacements.
let imageBackup = null;
let imageOptimizationBusy = false;
const backupButton = $("[data-image-backup]");
const optimizeButton = $("[data-image-optimize]");
const optimizationStatus = $("[data-image-optimization-status]");
function imageOptimizationMessage(text, error = false) {
  optimizationStatus.textContent = text;
  optimizationStatus.classList.toggle("error", error);
}
async function listImageObjects() {
  const result = [];
  for (const bucket of ["products", "site"]) {
    for (let offset = 0; ; offset += 100) {
      const { data, error } = await supabase.storage.from(bucket).list("", {
        limit: 100, offset, sortBy: { column: "name", order: "asc" }
      });
      if (error) throw error;
      if (data.some(item => !item.id)) throw new Error("Hay carpetas anidadas. No se modificó ninguna imagen.");
      for (const item of data) {
        const type = item.metadata?.mimetype;
        const size = Number(item.metadata?.size);
        if (!IMAGE_MIME_EXTENSIONS[type] || !Number.isSafeInteger(size) || size <= 0) continue;
        result.push({ bucket, name: item.name, size, type, cacheControl: item.metadata?.cacheControl, updatedAt: item.updated_at, createdAt: item.created_at });
      }
      if (data.length < 100) break;
    }
  }
  return result;
}
// Only these retired category images have no storefront or admin field.
const retiredImageKeys = new Set([
  "category_brazaletes_image", "category_charms_image", "category_combos_image",
  "category_dijes_image", "category_packaging_image"
]);
const orphanButton = $("[data-image-cleanup]");
const scanButton = $("[data-image-scan]");
const cacheButton = $("[data-image-extend-cache]");
let maintenanceScanBusy = false;

function imageKey(file) { return file.bucket + "/" + file.name; }

function managedImageFromUrl(value) {
  try {
    const url = new URL(value);
    for (const bucket of ["products", "site"]) {
      const base = new URL(supabase.storage.from(bucket).getPublicUrl("__file__").data.publicUrl);
      const prefix = base.pathname.slice(0, -"__file__".length);
      if (url.origin !== base.origin || !url.pathname.startsWith(prefix)) continue;
      const name = decodeURIComponent(url.pathname.slice(prefix.length));
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(webp|png|jpe?g)$/i.test(name)) return { bucket, name };
    }
  } catch { /* External or unrecognized URLs are never removed. */ }
  return null;
}

async function readImageReferenceRows(table, columns, order) {
  const result = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from(table).select(columns).order(order).range(offset, offset + 499);
    if (error || !Array.isArray(data)) throw error || new Error("No se pudieron revisar las referencias de " + table);
    result.push(...data);
    if (data.length < 500) return result;
  }
}

async function readImageReferences({ ignoreRetired = false } = {}) {
  if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
  const { data: auth, error } = await supabase.auth.getUser();
  if (error || !auth?.user) throw error || new Error("Se cerró la sesión.");
  await verifyAdmin(auth.user);
  const [productRows, contentRows, orderRows, menuRows] = await Promise.all([
    readImageReferenceRows("products", "id,image_url,gallery_urls,updated_at", "id"),
    readImageReferenceRows("site_content", "key,value", "key"),
    readImageReferenceRows("orders", "id,items", "id"),
    readImageReferenceRows("menu_items", "id,target_value", "id")
  ]);
  const retired = contentRows.filter(row => retiredImageKeys.has(row.key) && managedImageFromUrl(row.value));
  const effective = ignoreRetired ? contentRows.filter(row => !retired.some(old => old.key === row.key)) : contentRows;
  // A conservative filename match also preserves links embedded in JSON and historical orders.
  const serialized = JSON.stringify([productRows, effective, orderRows, menuRows]);
  return { retired, productRows, contentRows, orderRows, menuRows, has: file => serialized.includes(file.name) };
}

async function lookupImage(file) {
  const { data, error } = await supabase.storage.from(file.bucket).list("", { limit: 100, search: file.name });
  if (error || !Array.isArray(data)) throw error || new Error("No se pudo verificar " + file.name);
  return data.find(item => item.name === file.name);
}

function imageCacheSeconds(value) {
  const match = String(value ?? "").match(/(?:^|[,;]\s*)max-age\s*=\s*(\d+)/i) || String(value ?? "").match(/^(\d+)$/);
  return match ? Number(match[1]) : null;
}

async function extendImageCache() {
  if (imageOptimizationBusy || maintenanceScanBusy) return false;
  imageOptimizationBusy = true;
  cacheButton.disabled = true;
  let updated = 0, skipped = 0;
  try {
    if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
    const { data: auth, error: authError } = await supabase.auth.getUser();
    if (authError || !auth?.user) throw authError || new Error("Se cerró la sesión.");
    await verifyAdmin(auth.user);
    const files = await listImageObjects();
    const unknown = files.filter(file => imageCacheSeconds(file.cacheControl) === null).length;
    const candidates = files.filter(file => {
      const seconds = imageCacheSeconds(file.cacheControl);
      return seconds !== null && seconds < IMAGE_CACHE_SECONDS;
    });
    if (!candidates.length) {
      imageOptimizationMessage(unknown ? "No hay imágenes con caché corta conocida. Algunas no informan su duración." : "Las imágenes ya tienen una caché de siete días o más.");
      return unknown === 0;
    }
    for (const file of candidates) {
      if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
      imageOptimizationMessage(`Ampliando caché: ${updated + skipped + 1}/${candidates.length}.`);
      // Download the exact original; do not re-encode, rename, or edit references.
      const bucket = supabase.storage.from(file.bucket);
      const { data: original, error: downloadError } = await bucket.download(file.name);
      if (downloadError || !original || original.size !== file.size) throw downloadError || new Error("La imagen cambió antes de actualizar la caché.");
      const before = await lookupImage(file);
      if (!before || before.updated_at !== file.updatedAt || Number(before.metadata?.size) !== file.size ||
          before.metadata?.mimetype !== file.type || imageCacheSeconds(before.metadata?.cacheControl) !== imageCacheSeconds(file.cacheControl)) {
        skipped++;
        continue;
      }
      if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
      const { error } = await bucket.update(file.name, new Blob([original], { type: file.type }), {
        contentType: file.type, cacheControl: String(IMAGE_CACHE_SECONDS), upsert: false
      });
      if (error) throw error;
      const after = await lookupImage(file);
      if (!after || Number(after.metadata?.size) !== file.size || after.metadata?.mimetype !== file.type ||
          imageCacheSeconds(after.metadata?.cacheControl) !== IMAGE_CACHE_SECONDS) {
        throw new Error("No se pudo confirmar la caché de " + file.name);
      }
      updated++;
    }
    imageOptimizationMessage(`Caché de siete días aplicada a ${updated} imágenes. ${skipped ? skipped + " cambiaron durante la revisión; volvé a revisar si hace falta. " : ""}No se modificaron las imágenes ni sus enlaces.`);
    return skipped === 0 && unknown === 0;
  } catch (error) {
    imageOptimizationMessage(`Caché actualizada en ${updated} imágenes. Proceso detenido: ${error.message}`, true);
    return false;
  } finally {
    imageOptimizationBusy = false;
    cacheButton.disabled = false;
  }
}

// The approved one-time migration runs on the next successful admin login.
const IMAGE_CACHE_MIGRATION_KEY = "pandoraImageCacheSevenDays20261227";
async function runImageCacheMigration({ manual = false } = {}) {
  if (!manual && localStorage.getItem(IMAGE_CACHE_MIGRATION_KEY) === "done") return;
  if (await extendImageCache()) localStorage.setItem(IMAGE_CACHE_MIGRATION_KEY, "done");
}
cacheButton?.addEventListener("click", () => runImageCacheMigration({ manual: true }));

async function deleteIfUnreferenced(file, expected = null) {
  const before = await lookupImage(file);
  if (!before) return false;
  if (expected && (Number(before.metadata?.size) !== expected.size || before.updated_at !== expected.updatedAt)) return false;
  const refs = await readImageReferences();
  if (refs.has(file)) return false;
  if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
  const { error } = await supabase.storage.from(file.bucket).remove([file.name]);
  if (error) throw error;
  if (await lookupImage(file)) throw new Error("No se pudo confirmar la eliminación de " + file.name);
  return true;
}

function productImageUrls(product) {
  return product ? [product.image_url, ...(product.gallery_urls || [])].filter(Boolean) : [];
}

async function cleanupPreviousImages(previous = [], next = []) {
  const preserved = new Set(next);
  const candidates = new Map();
  previous.filter(url => !preserved.has(url)).forEach(url => {
    const file = managedImageFromUrl(url);
    if (file) candidates.set(imageKey(file), file);
  });
  if (!candidates.size) return;
  try {
    if (imageOptimizationBusy || maintenanceScanBusy) throw new Error("Hay un mantenimiento de imágenes en curso.");
    // Cleanup runs only after the save/delete is confirmed, never when hiding a record.
    for (const file of candidates.values()) await deleteIfUnreferenced(file);
  } catch (error) {
    console.warn("Limpieza de imágenes pendiente", error);
    message("[data-dashboard-loading]", "Los cambios se guardaron. Quedaron imágenes pendientes de limpiar desde Textos y fotos.", true);
  }
}

scanButton?.addEventListener("click", async () => {
  if (imageOptimizationBusy || maintenanceScanBusy) return;
  maintenanceScanBusy = true;
  scanButton.disabled = true;
  try {
    imageOptimizationMessage("Revisando archivos y referencias...");
    const [files, refs] = await Promise.all([listImageObjects(), readImageReferences({ ignoreRetired: true })]);
    const orphaned = files.filter(file => !refs.has(file));
    imageOptimizationMessage(`${orphaned.length} imágenes sin uso (${(orphaned.reduce((sum, file) => sum + file.size, 0) / 1000000).toFixed(2)} MB). ${files.length - orphaned.length} imágenes protegidas. ${refs.retired.length} referencias de categorías antiguas.`);
  } catch (error) { imageOptimizationMessage("No se pudo completar la revisión: " + error.message, true); }
  finally { maintenanceScanBusy = false; scanButton.disabled = false; }
});

orphanButton?.addEventListener("click", async () => {
  if (imageOptimizationBusy || maintenanceScanBusy || !imageBackup) return;
  if (!confirm("¿Eliminar definitivamente las imágenes sin uso que tienen respaldo verificado? Se conservan las imágenes de productos ocultos, promociones inactivas y pedidos.")) return;
  imageOptimizationBusy = true;
  backupButton.disabled = true;
  optimizeButton.disabled = true;
  orphanButton.disabled = true;
  if (scanButton) scanButton.disabled = true;
  const backup = imageBackup;
  let deleted = 0, retiredDeleted = 0, saved = 0;
  try {
    const [files, refs] = await Promise.all([listImageObjects(), readImageReferences({ ignoreRetired: true })]);
    const backed = new Map(backup.files.map(file => [imageKey(file), file]));
    const current = new Map(files.map(file => [imageKey(file), file]));
    const verifiedBackups = new Set();
    const verifyBackup = async file => {
      const old = backed.get(imageKey(file));
      if (!old || file.size !== old.size || file.updatedAt !== old.updatedAt) return false;
      const handle = await backup.folders[file.bucket].getFileHandle(file.name);
      const original = await handle.getFile();
      const digest = await crypto.subtle.digest("SHA-256", await original.arrayBuffer());
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (hash !== old.sha256) throw new Error("El respaldo no coincide: " + file.name);
      verifiedBackups.add(imageKey(file));
      return true;
    };
    const candidates = files.filter(file => !refs.has(file) && Date.parse(file.createdAt) < Date.now() - 86400000);
    // Verify all eligible backups before any removal.
    for (const file of candidates) await verifyBackup(file);
    // Remove only the explicitly identified legacy keys, whose files are backed up or already absent.
    for (const row of refs.retired) {
      const file = managedImageFromUrl(row.value);
      const actual = file && current.get(imageKey(file));
      if (!file || (actual && !verifiedBackups.has(imageKey(file)) && !await verifyBackup(actual))) continue;
      const { data, error } = await supabase.from("site_content").delete().eq("key", row.key).eq("value", row.value).select("key");
      if (error) throw error;
      retiredDeleted += data?.length || 0;
    }
    for (const bucket of ["products", "site"]) {
      const eligible = candidates.filter(file => file.bucket === bucket && verifiedBackups.has(imageKey(file)));
      for (let i = 0; i < eligible.length; i += 20) {
        imageOptimizationMessage(`Limpiando imágenes de ${bucket} · ${deleted} eliminadas.`);
        const [snapshot, freshRefs] = await Promise.all([listImageObjects(), readImageReferences()]);
        const latest = new Map(snapshot.map(file => [imageKey(file), file]));
        const batch = eligible.slice(i, i + 20).filter(file => {
          const currentFile = latest.get(imageKey(file));
          return currentFile && currentFile.size === file.size && currentFile.updatedAt === file.updatedAt && !freshRefs.has(file);
        });
        if (!batch.length) continue;
        if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
        const { error } = await supabase.storage.from(bucket).remove(batch.map(file => file.name));
        if (error) throw error;
        const after = new Set((await listImageObjects()).map(imageKey));
        for (const file of batch) {
          if (after.has(imageKey(file))) throw new Error("No se pudo confirmar la eliminación de " + file.name);
          deleted++;
          saved += file.size;
        }
      }
    }
    const [remaining, liveRefs] = await Promise.all([listImageObjects(), readImageReferences()]);
    const pending = remaining.filter(file => !liveRefs.has(file)).length;
    imageOptimizationMessage(`Eliminadas: ${deleted} imágenes (${(saved / 1000000).toFixed(2)} MB) y ${retiredDeleted} referencias antiguas. Pendientes sin uso: ${pending}. Respaldo conservado; ya podés optimizar las fotos restantes.`);
  } catch (error) {
    imageOptimizationMessage(`Limpieza detenida: ${deleted} imágenes eliminadas. El respaldo sigue intacto. ${error.message}`, true);
  } finally {
    imageOptimizationBusy = false;
    backupButton.disabled = false;
    optimizeButton.disabled = Boolean(backup.cleanupOnly);
    orphanButton.disabled = false;
    if (scanButton) scanButton.disabled = false;
  }
});

// A verified ZIP backup can be imported when the browser cannot save to a local folder.
// Only ordinary, uncompressed ZIP archives with the exact file manifest are accepted.
const importBackupInput = $("[data-image-import-backup]");
async function readStoredZip(file) {
  const bytes = await file.arrayBuffer();
  const view = new DataView(bytes);
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= bytes.byteLength && view.getUint32(offset, true) === 0x04034b50) {
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const size = view.getUint32(offset + 18, true);
    const rawSize = view.getUint32(offset + 22, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const dataStart = offset + 30 + nameLength + extraLength;
    const end = dataStart + size;
    if ((flags & 9) || method !== 0 || size !== rawSize || end > bytes.byteLength) throw new Error("El ZIP debe estar guardado sin compresión.");
    const name = new TextDecoder().decode(bytes.slice(offset + 30, offset + 30 + nameLength));
    if (entries.has(name) || !(name === "manifest.json" || /^(products|site)\/[0-9a-f-]+\.(webp|png|jpe?g)$/i.test(name))) throw new Error("El ZIP contiene una ruta no válida.");
    entries.set(name, new Blob([bytes.slice(dataStart, end)]));
    offset = end;
  }
  if (!entries.has("manifest.json") || entries.size < 2) throw new Error("No se encontró un respaldo válido.");
  return entries;
}
importBackupInput?.addEventListener("change", async () => {
  const archive = importBackupInput.files[0];
  if (!archive || imageOptimizationBusy || maintenanceScanBusy) return;
  imageOptimizationBusy = true;
  imageBackup = null;
  backupButton.disabled = true;
  optimizeButton.disabled = true;
  orphanButton.disabled = true;
  if (scanButton) scanButton.disabled = true;
  try {
    imageOptimizationMessage("Verificando el archivo ZIP y sus imágenes...");
    const entries = await readStoredZip(archive);
    const manifest = JSON.parse(await entries.get("manifest.json").text());
    if (!Array.isArray(manifest) || manifest.length !== entries.size - 1) throw new Error("El manifiesto no coincide con los archivos.");
    const current = new Map((await listImageObjects()).map(file => [imageKey(file), file]));
    const verified = [];
    const filesByKey = new Map();
    for (const saved of manifest) {
      const key = imageKey(saved);
      const blob = entries.get(key);
      if (!blob || filesByKey.has(key) || blob.size !== Number(saved.size)) throw new Error("Archivo faltante o duplicado: " + key);
      const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (hash !== saved.sha256) throw new Error("La copia no coincide: " + key);
      filesByKey.set(key, blob);
      const actual = current.get(key);
      if (actual && actual.size === blob.size && Date.parse(actual.updatedAt) === Date.parse(saved.updatedAt)) verified.push({ ...actual, sha256: hash });
    }
    if (!verified.length) throw new Error("Ninguna imagen del respaldo coincide con los archivos actuales.");
    const folders = Object.fromEntries(["products", "site"].map(bucket => [bucket, {
      getFileHandle: async name => {
        const file = filesByKey.get(bucket + "/" + name);
        if (!file) throw new Error("Falta el original " + name);
        return { getFile: async () => file };
      }
    }]));
    imageBackup = { files: verified, folders, name: archive.name, cleanupOnly: false };
    orphanButton.disabled = false;
    optimizeButton.disabled = false;
    imageOptimizationMessage(`ZIP verificado: ${verified.length} imágenes coinciden con Storage. Ya podés optimizar las que están en uso o eliminar las que no tienen referencias.`);
  } catch (error) { imageOptimizationMessage("No se pudo usar el ZIP: " + error.message, true); }
  finally {
    imageOptimizationBusy = false;
    backupButton.disabled = false;
    if (scanButton) scanButton.disabled = false;
    importBackupInput.value = "";
  }
});


const zipBackupButton = $("[data-image-download-zip]");
const crcTable = Uint32Array.from({length: 256}, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
async function makeStoredZip(entries) {
  const parts = [], central = [];
  let offset = 0, centralSize = 0;
  for (const [name, blob] of entries) {
    const data = new Uint8Array(await blob.arrayBuffer());
    const filename = new TextEncoder().encode(name);
    const crc = crc32(data);
    const header = new Uint8Array(30 + filename.length);
    const h = new DataView(header.buffer);
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true);
    h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
    h.setUint16(26, filename.length, true); header.set(filename, 30);
    const directory = new Uint8Array(46 + filename.length);
    const d = new DataView(directory.buffer);
    d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); d.setUint16(6, 20, true);
    d.setUint32(16, crc, true); d.setUint32(20, data.length, true); d.setUint32(24, data.length, true);
    d.setUint16(28, filename.length, true); d.setUint32(42, offset, true); directory.set(filename, 46);
    parts.push(header, blob); central.push(directory); offset += header.length + blob.size; centralSize += directory.length;
  }
  const end = new Uint8Array(22), e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, entries.length, true); e.setUint16(10, entries.length, true);
  e.setUint32(12, centralSize, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], {type:"application/zip"});
}
zipBackupButton?.addEventListener("click", async () => {
  if (imageOptimizationBusy || maintenanceScanBusy) return;
  imageOptimizationBusy = true;
  zipBackupButton.disabled = backupButton.disabled = true;
  optimizeButton.disabled = orphanButton.disabled = true;
  imageBackup = null;
  try {
    const [files, refs] = await Promise.all([listImageObjects(), readImageReferences()]);
    const selected = files.filter(file => refs.has(file));
    if (!selected.length) throw new Error("No hay imágenes en uso para respaldar.");
    const entries = [];
    for (let i = 0; i < selected.length; i++) {
      const file = selected[i];
      imageOptimizationMessage(`Preparando respaldo ZIP: ${i+1}/${selected.length}.`);
      const {data, error} = await supabase.storage.from(file.bucket).download(file.name);
      if (error || !data || data.size !== file.size) throw error || new Error("La imagen cambió: " + file.name);
      const digest = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
      file.sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
      entries.push([imageKey(file), data]);
    }
    entries.push(["manifest.json", new Blob([JSON.stringify(selected,null,2)])]);
    const zip = await makeStoredZip(entries);
    const filename = "Pandora-Dup-originales-" + new Date().toISOString().replace(/[:.]/g,"-") + ".zip";
    const link = document.createElement("a");
    const url = URL.createObjectURL(zip);
    link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    imageOptimizationMessage(`Respaldo ZIP preparado: ${selected.length} imágenes. Importá el ZIP descargado para verificarlo y habilitar la optimización.`);
  } catch (error) {
    imageOptimizationMessage("No se pudo preparar el respaldo ZIP: " + error.message, true);
  } finally {
    imageOptimizationBusy = false;
    zipBackupButton.disabled = backupButton.disabled = false;
  }
});

async function copyToFolder(folder, name, blob) {
  const handle = await folder.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  await writer.write(blob);
  await writer.close();
  const verified = await handle.getFile();
  if (verified.size !== blob.size) throw new Error("No se pudo verificar el respaldo de " + name);
  const [a, b] = await Promise.all([blob.arrayBuffer(), verified.arrayBuffer()]);
  const [hashA, hashB] = await Promise.all([crypto.subtle.digest("SHA-256", a), crypto.subtle.digest("SHA-256", b)]);
  if (new Uint8Array(hashA).some((byte, i) => byte !== new Uint8Array(hashB)[i])) {
    throw new Error("La copia de seguridad no coincide con el original: " + name);
  }
  return Array.from(new Uint8Array(hashA), byte => byte.toString(16).padStart(2, "0")).join("");
}
backupButton?.addEventListener("click", async () => {
  if (imageOptimizationBusy || maintenanceScanBusy) return;
  if (!window.showDirectoryPicker) {
    imageOptimizationMessage("Abrí el panel en Chrome o Edge de escritorio para guardar una carpeta de respaldo.", true);
    return;
  }
  imageOptimizationBusy = true;
  imageBackup = null;
  backupButton.disabled = true;
  optimizeButton.disabled = true;
  if (orphanButton) orphanButton.disabled = true;
  try {
    const parent = await window.showDirectoryPicker({ mode: "readwrite" });
    const name = "Pandora-Dup-originales-" + new Date().toISOString().replace(/[:.]/g, "-");
    const root = await parent.getDirectoryHandle(name, { create: true });
    const files = await listImageObjects();
    if (!files.length) throw new Error("No se encontraron imágenes para respaldar.");
    const folders = {
      products: await root.getDirectoryHandle("products", { create: true }),
      site: await root.getDirectoryHandle("site", { create: true })
    };
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      imageOptimizationMessage(`Guardando y verificando originales: ${i + 1}/${files.length}.`);
      const { data, error } = await supabase.storage.from(file.bucket).download(file.name);
      if (error || !data) throw error || new Error("No se pudo descargar " + file.name);
      if (data.size !== file.size) throw new Error("La imagen cambió durante el respaldo: " + file.name);
      file.sha256 = await copyToFolder(folders[file.bucket], file.name, data);
    }
    await copyToFolder(root, "manifest.json", new Blob([JSON.stringify(files, null, 2)], { type: "application/json" }));
    imageBackup = { files, folders, name };
    optimizeButton.disabled = false;
    if (orphanButton) orphanButton.disabled = false;
    imageOptimizationMessage(`Respaldo verificado: ${files.length} imágenes en ${name}. Revisá la carpeta antes de continuar.`);
  } catch (error) {
    imageOptimizationMessage(error.name === "AbortError" ? "Se canceló el respaldo." : "Respaldo incompleto: " + error.message, true);
  } finally {
    imageOptimizationBusy = false;
    backupButton.disabled = false;
  }
});

async function convertStoredImage(file, blob, refs) {
  // Historical order/menu references must retain their URL. Do not rewrite them.
  if (JSON.stringify([refs.orderRows, refs.menuRows]).includes(file.name)) return false;
  const oldUrl = supabase.storage.from(file.bucket).getPublicUrl(file.name).data.publicUrl;
  const matches = value => typeof value === "string" && value.includes(oldUrl);
  const products = refs.productRows.filter(row => matches(row.image_url) || (row.gallery_urls || []).some(matches));
  const content = refs.contentRows.filter(row => matches(row.value));
  if (!products.length && !content.length) return false;
  const newFile = {bucket:file.bucket, name:crypto.randomUUID() + ".webp"};
  const newUrl = supabase.storage.from(file.bucket).getPublicUrl(newFile.name).data.publicUrl;
  const change = value => matches(value) ? value.split(oldUrl).join(newUrl) : value;
  const {error:uploadError} = await supabase.storage.from(file.bucket).upload(newFile.name, blob, {
    contentType:"image/webp", cacheControl:"604800", upsert:false
  });
  if (uploadError) throw uploadError;
  const written = await lookupImage(newFile);
  if (!written || Number(written.metadata?.size) !== blob.size || written.metadata?.mimetype !== "image/webp") {
    throw new Error("No se pudo verificar la nueva imagen. Se conservó el original: " + file.name);
  }
  // Every changed row is conditional on the value/version read from the admin panel.
  // If a concurrent edit or error occurs, both files remain valid; don't delete either.
  for (const row of products) {
    const nextUrl = change(row.image_url);
    const nextGallery = (row.gallery_urls || []).map(change);
    let query = supabase.from("products").update({image_url:nextUrl, gallery_urls:nextGallery, updated_at:new Date().toISOString()}).eq("id",row.id);
    query = row.updated_at == null ? query.is("updated_at",null) : query.eq("updated_at",row.updated_at);
    const {data,error} = await query.select("id");
    if (error || data?.length !== 1) throw error || new Error("El producto cambió durante la optimización. Ambas fotos se conservaron.");
  }
  for (const row of content) {
    const {data,error} = await supabase.from("site_content").update({value:change(row.value),updated_at:new Date().toISOString()}).eq("key",row.key).eq("value",row.value).select("key");
    if (error || data?.length !== 1) throw error || new Error("El contenido cambió durante la optimización. Ambas fotos se conservaron.");
  }
  const fresh = await readImageReferences();
  if (!fresh.has(newFile) || fresh.has(file)) throw new Error("Quedaron referencias antiguas. Ambas fotos se conservaron.");
  const removed = await deleteIfUnreferenced(file, file);
  if (!removed) throw new Error("La foto anterior no se eliminó porque cambió o sigue referenciada; se conserva el respaldo.");
  return true;
}

optimizeButton?.addEventListener("click", async () => {
  if (imageOptimizationBusy || maintenanceScanBusy || !imageBackup) return;
  if (!confirm("¿Confirmás que guardaste el respaldo? Se reducirán las imágenes en uso y se convertirán a WebP cuando sea posible. Se actualizarán las referencias desde el panel y se verificará cada reemplazo antes de retirar el original.")) return;
  imageOptimizationBusy = true;
  backupButton.disabled = true;
  optimizeButton.disabled = true;
  const backup = imageBackup;
  if (orphanButton) orphanButton.disabled = true;
  let saved = 0, optimized = 0, skipped = 0, converted = 0;
  try {
    const current = new Map((await listImageObjects()).map(file => [file.bucket + "/" + file.name, file]));
    const imageRefs = await readImageReferences();
    for (let i = 0; i < backup.files.length; i++) {
      const file = backup.files[i];
      if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
      imageOptimizationMessage(`Optimizando ${i + 1}/${backup.files.length} · ${optimized} reemplazadas · ${(saved / 1000000).toFixed(1)} MB ahorrados.`);
      const latest = current.get(file.bucket + "/" + file.name);
      if (!latest || !imageRefs.has(file) || latest.size !== file.size || latest.updatedAt !== file.updatedAt) { skipped++; continue; }
      const handle = await backup.folders[file.bucket].getFileHandle(file.name);
      const original = await handle.getFile();
      const digest = await crypto.subtle.digest("SHA-256", await original.arrayBuffer());
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (hash !== file.sha256) throw new Error("El respaldo ya no coincide: " + file.name);
      const typedOriginal = new Blob([original], {type:file.type});
      const freshRefs = file.type === "image/webp" ? imageRefs : await readImageReferences();
      if (!freshRefs.has(file)) { skipped++; continue; }
      const canConvert = file.type !== "image/webp" && !JSON.stringify([freshRefs.orderRows,freshRefs.menuRows]).includes(file.name);
      let blob = await optimizeImage(typedOriginal, file.bucket, canConvert ? "image/webp" : file.type);
      if (blob.size >= file.size * 0.9 || blob.type === typedOriginal.type && blob.size === typedOriginal.size) { skipped++; continue; }
      if (canConvert && blob.type === "image/webp") {
        const beforeConversion = await lookupImage(file);
        if (!beforeConversion || Number(beforeConversion.metadata?.size) !== file.size || beforeConversion.updated_at !== file.updatedAt) { skipped++; continue; }
        if (await convertStoredImage(file, blob, freshRefs)) {
          optimized++; converted++; saved += file.size - blob.size;
          continue;
        }
        blob = await optimizeImage(typedOriginal, file.bucket, file.type);
        if (blob.size >= file.size * 0.9) { skipped++; continue; }
      }
      if (blob.type !== file.type) { skipped++; continue; }
      const lookup = async () => {
        const { data, error } = await supabase.storage.from(file.bucket).list("", { limit: 100, search: file.name });
        if (error) throw error;
        return data.find(item => item.name === file.name);
      };
      const before = await lookup();
      if (!document.body.hasAttribute("data-admin-authenticated")) throw new Error("Se cerró la sesión.");
      if (!before || Number(before.metadata?.size) !== file.size || before.updated_at !== file.updatedAt) { skipped++; continue; }
      const { error } = await supabase.storage.from(file.bucket).update(file.name, blob, {
        contentType: file.type, cacheControl: "604800"
      });
      if (error) throw error;
      optimized++;
      saved += file.size - blob.size;
      const after = await lookup();
      if (!after || Number(after.metadata?.size) !== blob.size || after.metadata?.mimetype !== file.type) {
        throw new Error("No se pudo confirmar el reemplazo de " + file.name + ". Revisá el original en el respaldo.");
      }
    }
    if (converted) {
      await Promise.all([loadProducts(), loadContent()]);
      localStorage.setItem("pandoraProductsUpdatedAt", String(Date.now()));
    }
    imageOptimizationMessage(`Listo: ${optimized} imágenes optimizadas (${converted} convertidas a WebP), ${skipped} conservadas y ${(saved / 1000000).toFixed(1)} MB ahorrados. El respaldo sigue en ${backup.name}.`);
  } catch (error) {
    imageOptimizationMessage(`Proceso detenido: ${optimized} reemplazadas. El respaldo sigue intacto. ${error.message}`, true);
  } finally {
    imageBackup = null;
    imageOptimizationBusy = false;
    backupButton.disabled = false;
    optimizeButton.disabled = true;
  }
});

function cropConfig(input) {
  if (input.name === "hero_image_file") return { ratio: 1.25, label: "Portada de inicio · encuadre principal" };
  if (input.name === "editorial_main_image_file") return { ratio: 0.82, label: "Editorial principal" };
  if (input.name === "editorial_small_image_file") return { ratio: 1.5, label: "Editorial secundaria" };
  if (input.name === "promotion_image") return { ratio: 2.4, label: "Tarjeta de promoción" };
  if (input.name === "gallery") return { ratio: 0.78, label: "Galería de producto · tarjeta de catálogo" };
  return { ratio: 0.78, label: "Producto · tarjeta de catálogo" };
}

function drawCrop() {
  if (!cropState) return;
  const canvas = $("[data-crop-canvas]");
  const stage = $("[data-crop-stage]");
  const context = canvas.getContext("2d");
  const { image, ratio } = cropState;
  const outputWidth = ratio >= 1 ? 1200 : Math.round(1200 * ratio);
  const outputHeight = Math.round(outputWidth / ratio);
  stage.style.aspectRatio = String(ratio);
  canvas.width = outputWidth;
  canvas.height = outputHeight;

  const coverScale = Math.max(outputWidth / image.naturalWidth, outputHeight / image.naturalHeight);
  const scale = coverScale * Number($("[data-crop-zoom]").value);
  const width = image.naturalWidth * scale;
  const height = image.naturalHeight * scale;
  const availableX = Math.max(0, (width - outputWidth) / 2);
  const availableY = Math.max(0, (height - outputHeight) / 2);
  const offsetX = Number($("[data-crop-x]").value) / 100 * availableX;
  const offsetY = Number($("[data-crop-y]").value) / 100 * availableY;

  context.fillStyle = "#f5f1e8";
  context.fillRect(0, 0, outputWidth, outputHeight);
  context.drawImage(
    image,
    (outputWidth - width) / 2 + offsetX,
    (outputHeight - height) / 2 + offsetY,
    width,
    height
  );
}

function closeImageEditor(resetInput = false) {
  if (resetInput && cropState?.input) {
    cropState.input.value = "";
    if (cropState.input.name === "gallery") {

      galleryEditQueue = [];
    }
  }
  if (cropState?.objectUrl) URL.revokeObjectURL(cropState.objectUrl);
  cropState = null;
  $("[data-crop-stage]").style.aspectRatio = "";
  $("[data-image-editor]").classList.add("hidden");
}

function openImageEditor(input, file, galleryIndex = null) {
  const objectUrl = URL.createObjectURL(file);
  const image = new Image();
  image.onload = () => {
    const config = cropConfig(input);
    cropState = {
      input,
      image,
      objectUrl,
      original: file,
      galleryIndex,
      ratio: config.ratio
    };
    $("[data-crop-destination]").textContent = `Vista exacta: ${config.label}`;
    $("[data-crop-zoom]").value = "1";
    $("[data-crop-x]").value = "0";
    $("[data-crop-y]").value = "0";
    $("[data-image-editor]").classList.remove("hidden");
    drawCrop();
  };
  image.onerror = () => {
    URL.revokeObjectURL(objectUrl);
    input.value = "";
    alert("No se pudo abrir esa imagen.");
  };
  image.src = objectUrl;
}

document.querySelectorAll('input[type="file"][accept*="image"]').forEach(input => {
  input.addEventListener("change", () => {
    const files = [...input.files];
    if (!files.length) return;
    if (input.name === "gallery") {
      galleryEditQueue = files.slice(1);
      input.value = "";
    }
    openImageEditor(input, files[0]);
  });
});
document.querySelectorAll(".photo-field").forEach(field => {
  field.querySelectorAll('input[type="range"]').forEach(control =>
    control.addEventListener("input", () => updatePhotoPreview(field))
  );
});

document.querySelectorAll("[data-crop-zoom],[data-crop-x],[data-crop-y]")
  .forEach(control => control.addEventListener("input", drawCrop));
document.querySelectorAll("[data-image-cancel]")
  .forEach(button => button.addEventListener("click", () => closeImageEditor(true)));
$("[data-image-apply]").addEventListener("click", () => {
  if (!cropState) return;
  const current = cropState;
  const { input } = current;
  $("[data-crop-canvas]").toBlob(blob => {
    if (!blob || cropState !== current) return;
    const file = new File([blob], `${crypto.randomUUID()}.webp`, { type: "image/webp" });
    if (input.name !== "gallery") editedImages.set(input, file);
    input.closest("label").classList.add("image-ready");
    const photoField = input.closest(".photo-field");
    if (photoField) {
      if (photoField.dataset.previewUrl) URL.revokeObjectURL(photoField.dataset.previewUrl);
      photoField.dataset.previewUrl = URL.createObjectURL(file);
      updatePhotoPreview(photoField);
    }
    if (input.name === "gallery") {
      confirmGalleryPhoto(file, current.original, current.galleryIndex);
      if (galleryEditQueue.length) {
        const next = galleryEditQueue.shift();
        closeImageEditor();
        openImageEditor(input, next);
        return;
      }
    } else {
      renderPendingUploadPreview(input, file);
    }
    closeImageEditor();
  }, "image/webp", 0.9);
});

document.addEventListener("click", event => {
  const galleryButton = event.target.closest("[data-readjust-gallery]");
  if (galleryButton) {
    const input = $("[data-product-form]").elements.gallery;
    const index = Number(galleryButton.dataset.readjustGallery);
    const original = galleryItems[index]?.original;
    if (original) openImageEditor(input, original, index);
    return;
  }
  const button = event.target.closest("[data-readjust-image]");
  if (!button) return;
  const field = button.closest(".photo-field");
  const input = field?.querySelector('input[type="file"]')
    || button.closest("[data-promotion-form]")?.elements.promotion_image
    || $("[data-product-form]").elements.image;
  const original = input?.files[0];
  if (original) openImageEditor(input, original);
});

async function verifyAdmin(user) {
  const { data, error } = await supabase
    .from("admins")
    .select("user_id")
    .eq("user_id", user.id)
    .maybeSingle();
  if (error || !data) {
    await supabase.auth.signOut();
    throw new Error("Esta cuenta no tiene permisos de administración.");
  }
}

async function initAdmin() {
  if (!isSupabaseConfigured) {
    $("[data-setup-warning]").classList.remove("hidden");
    $("[data-login-form] button").disabled = true;
    return;
  }
  supabase = await createSupabaseClient();
  showLogin();
  $("[data-login-form] button").disabled = false;
}

async function loadDashboardData() {
  const panels = [...document.querySelectorAll("[data-panel]")];
  panels.forEach(panel => { panel.inert = true; });
  const status = $("[data-dashboard-loading]");
  status.textContent = "Cargando las secciones del panel...";
  status.classList.remove("error");
  const unlock = async (promise, names) => {
    await promise;
    panels.filter(panel => names.includes(panel.dataset.panel)).forEach(panel => { panel.inert = false; });
  };
  const ordersReady = loadOrders();
  const categoriesReady = loadCategories();
  const productsReady = loadProducts();
  const contentReady = loadContent();
  const results = await Promise.allSettled([
    unlock(ordersReady, ["orders"]),
    unlock(Promise.all([productsReady, categoriesReady]), ["products"]),
    unlock(contentReady, ["content"]),
    unlock(Promise.all([productsReady, categoriesReady, contentReady]), ["promotions"])
  ]);
  const failed = results.some(result => result.status === "rejected");
  status.textContent = failed ? "No se pudieron cargar algunas secciones. Recargá el panel para reintentar." : "";
  status.classList.toggle("error", failed);
}

$("[data-login-form]").addEventListener("submit", async event => {
  event.preventDefault();
  const loginForm = event.currentTarget;
  const button = loginForm.querySelector('[type="submit"]');
  button.disabled = true;
  message("[data-login-message]", "Ingresando...");
  const form = new FormData(loginForm);
  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: form.get("email"),
      password: form.get("password")
    });
    if (error) return message("[data-login-message]", "Correo o contraseña incorrectos.", true);
    await verifyAdmin(data.user);
    showDashboard(data.user.email);
    loginForm.reset();
    await loadDashboardData();
    runImageCacheMigration().catch(error => imageOptimizationMessage("No se pudo ampliar la caché automáticamente: " + error.message, true));
  } catch (adminError) {
    showLogin();
    message("[data-login-message]", adminError.message, true);
  } finally {
    button.disabled = false;
  }
});

$("[data-logout]").addEventListener("click", async () => {
  showLogin();
  await supabase.auth.signOut();
});

window.addEventListener("pagehide", showLogin);

document.querySelectorAll("[data-tab]").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelectorAll("[data-tab]").forEach(item => item.classList.toggle("active", item === button));
    document.querySelectorAll("[data-panel]").forEach(panel =>
      panel.classList.toggle("hidden", panel.dataset.panel !== button.dataset.tab)
    );
  });
});

document.querySelectorAll("[data-admin-home-logo]").forEach(logo => {
  logo.addEventListener("click", event => {
    event.preventDefault();
    const firstTab = document.querySelector("[data-tab]");
    if (firstTab && !firstTab.classList.contains("active")) firstTab.click();
    history.replaceState(null, "", window.location.pathname);
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
});

$("[data-refresh-orders]").addEventListener("click", loadOrders);
$("[data-order-list]").addEventListener("click", async event => {
  const button = event.target.closest("[data-order-status]");
  if (!button) return;
  const status = button.dataset.orderStatus;
  if (status === "cancelled" && !confirm("¿Cancelar este pedido y devolver sus productos al stock?")) return;
  button.disabled = true;
  const update = { status };
  if (status === "contacted") update.contacted_at = new Date().toISOString();
  if (status === "completed") update.completed_at = new Date().toISOString();
  const { error } = await supabase
    .from("orders")
    .update(update)
    .eq("id", Number(button.dataset.orderId));
  if (error) {
    button.disabled = false;
    alert(error.message);
    return;
  }
  await Promise.all([loadOrders(), loadProducts()]);
  if (status === "cancelled") localStorage.setItem("pandoraProductsUpdatedAt", String(Date.now()));
});

$("[data-new-product]").addEventListener("click", openNewProduct);
$("[data-product-list]").addEventListener("click", event => {
  const button = event.target.closest("[data-edit-product]");
  if (button) openProduct(products.find(product => product.id === Number(button.dataset.editProduct)));
});
document.querySelectorAll("[data-close-product]").forEach(button => button.addEventListener("click", closeProduct));
$("[data-product-form]").elements.product_type.addEventListener("change", () => {
  updateProductTypeFields();
  if ($("[data-product-form]").elements.product_type.value === "composite" &&
      !$("[data-component-list]").children.length) addComponentRow();
});
$("[data-product-form]").elements.category.addEventListener("change", updateProductTypeFields);
$("[data-add-component]").addEventListener("click", () => addComponentRow());
$("[data-component-list]").addEventListener("click", event => {
  const button = event.target.closest("[data-remove-component]");
  if (button) button.closest(".component-row").remove();
});

$("[data-product-form]").addEventListener("submit", async event => {
  event.preventDefault();
  if (imageOptimizationBusy) return message("[data-product-message]", "Esperá a que termine el mantenimiento de imágenes.", true);
  message("[data-product-message]", "Guardando...");
  const form = event.currentTarget;
  const id = form.elements.id.value;
  const previousImages = productImageUrls(products.find(product => String(product.id) === String(id)));
  try {
    if (!form.elements.category.value ||
        !categories.some(category => category.id === form.elements.category.value)) {
      throw new Error("Elegí una categoría válida para el producto.");
    }
    const productType = form.elements.product_type.value;
    const components = [...$("[data-component-list]").querySelectorAll(".component-row")]
      .map(row => ({
        productId: Number(row.querySelector("[data-component-product]").value),
        quantity: Number(row.querySelector("[data-component-quantity]").value)
      }))
      .filter(component => component.productId);
    if (productType === "composite") {
      if (!components.length) throw new Error("Agregá el brazalete y los charms de la pulsera.");
      if (new Set(components.map(component => component.productId)).size !== components.length) {
        throw new Error("Cada componente debe aparecer una sola vez. Ajustá su cantidad en la misma fila.");
      }
      const selectedProducts = components.map(component =>
        products.find(product => product.id === component.productId)
      );
      if (selectedProducts.filter(product => product?.product_type === "base").length !== 1) {
        throw new Error("La pulsera debe usar exactamente un brazalete.");
      }
      if (selectedProducts.some(product => !product || !["base", "charm"].includes(product.product_type))) {
        throw new Error("La pulsera solo puede incluir un brazalete y charms.");
      }
    }
    const usesSizes = productType !== "composite" &&
      (productType === "base" || isBraceletCategory(form.elements.category.value));
    const storedProductType = usesSizes ? "base" : productType;
    const sizeStock = usesSizes ? collectSizeStock(form) : {};
    let imageUrl = form.elements.image_url.value;
    const productImage = editedImages.get(form.elements.image) || form.elements.image.files[0];
    if (productImage) imageUrl = await uploadImage(productImage);
    if (!imageUrl) throw new Error("Subí una foto o ingresá la URL de una imagen.");
    const galleryUrls = await uploadGallery();
    const record = {
      name: form.elements.name.value.trim(),
      category: form.elements.category.value,
      price: Number(form.elements.price.value),
      stock: productType === "composite" ? 0 : usesSizes ? sizeStockTotal({ size_stock: sizeStock }) : Number(form.elements.stock.value),
      size_stock: sizeStock,
      product_type: storedProductType,
      image_url: imageUrl,
      gallery_urls: galleryUrls,
      published: form.elements.published.checked,
      updated_at: new Date().toISOString()
    };
    const { data: savedProduct, error } = await saveProductRecord(record, id, {
      requireSizeStock: usesSizes
    });
    if (error) throw error;
    const { error: componentsError } = await supabase.rpc("replace_product_components", {
      p_product_id: savedProduct.id,
      p_components: productType === "composite" ? components : []
    });
    if (componentsError) throw componentsError;
    await loadProducts();
    localStorage.setItem("pandoraProductsUpdatedAt", String(Date.now()));
    closeProduct();
    await cleanupPreviousImages(previousImages, [imageUrl, ...galleryUrls]);
  } catch (error) {
    message("[data-product-message]", error.message, true);
  }
});

$("[data-delete-product]").addEventListener("click", async () => {
  if (imageOptimizationBusy) return message("[data-product-message]", "Esperá a que termine el mantenimiento de imágenes.", true);
  const id = Number($("[data-product-form]").elements.id.value);
  if (!id || !confirm("¿Querés eliminar este producto definitivamente?")) return;
  const previousImages = productImageUrls(products.find(product => Number(product.id) === id));
  const { error } = await supabase.from("products").delete().eq("id", id);
  if (error) return message("[data-product-message]", error.message, true);
  await loadProducts();
  localStorage.setItem("pandoraProductsUpdatedAt", String(Date.now()));
  closeProduct();
  await cleanupPreviousImages(previousImages);
});

$("[data-add-promotion-requirement]").addEventListener("click", () => {
  addPromotionRequirement();
  promotionRequirementsDirty = true;
});
$("[data-promotion-form]").elements.promotion_type.addEventListener("change", updatePromotionTypeFields);
$("[data-promotion-requirements]").addEventListener("change", event => {
  promotionRequirementsDirty = true;
  const matcher = event.target.closest("[data-promotion-matcher]");
  if (!matcher) return;
  const row = matcher.closest(".promotion-requirement-row");
  row.querySelector("[data-promotion-value]").innerHTML = promotionMatcherOptions(matcher.value);
});
$("[data-promotion-requirements]").addEventListener("click", event => {
  const button = event.target.closest("[data-remove-promotion-requirement]");
  if (button) {
    button.closest(".promotion-requirement-row").remove();
    promotionRequirementsDirty = true;
  }
});

$("[data-promotion-form]").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const editedPromotion = promotions.find(item => item.id === form.elements.id.value);
  const formRequirements = [...form.querySelectorAll(".promotion-requirement-row")].map(row => ({
    matcher: row.querySelector("[data-promotion-matcher]").value,
    value: row.querySelector("[data-promotion-value]").value,
    quantity: Number(row.querySelector("[data-promotion-quantity]").value)
  })).filter(requirement => requirement.value && requirement.quantity > 0);
  const requirements = editedPromotion && !promotionRequirementsDirty
    ? editedPromotion.requirements.map(requirement => ({ ...requirement }))
    : formRequirements;
  if (!requirements.length) return message("[data-promotion-message]", "Agregá al menos un requisito.", true);
  const type = form.elements.promotion_type.value;
  const promotion = {
    id: form.elements.id.value || crypto.randomUUID(),
    name: form.elements.name.value.trim(),
    type,
    price: type === "price" ? Number(form.elements.price.value) : null,
    gift: type === "gift" ? form.elements.gift.value.trim() : null,
    image_url: form.elements.promotion_image_url.value || null,
    priority: Number(form.elements.priority.value || 0),
    startsAt: editedPromotion?.startsAt || null,
    endsAt: editedPromotion?.endsAt || null,
    active: form.elements.active.checked,
    exclusive: form.elements.exclusive.checked,
    requirements
  };
  try {
    const imageFile = editedImages.get(form.elements.promotion_image) || form.elements.promotion_image.files[0];
    if (imageFile) promotion.image_url = await uploadImage(imageFile, "site");
    const index = promotions.findIndex(item => item.id === promotion.id);
    const nextPromotions = index >= 0
      ? promotions.map(item => item.id === promotion.id ? promotion : item)
      : [...promotions, promotion];
    await persistPromotions(index >= 0 ? "Promoción actualizada." : "Promoción creada.", nextPromotions);
    resetPromotionForm();
  } catch (error) {
    message("[data-promotion-message]", error.message, true);
  }
});

$("[data-promotion-list]").addEventListener("click", async event => {
  const editButton = event.target.closest("[data-edit-promotion]");
  const deleteButton = event.target.closest("[data-delete-promotion]");
  if (editButton) {
    const promotion = promotions.find(item => item.id === editButton.dataset.editPromotion);
    if (!promotion) return;
    const form = $("[data-promotion-form]");
    clearPendingImage(form.elements.promotion_image);
    form.elements.id.value = promotion.id;
    form.elements.name.value = promotion.name;
    form.elements.promotion_type.value = promotion.type || "price";
    form.elements.price.value = promotion.price ?? "";
    form.elements.gift.value = promotion.gift || "";
    form.elements.promotion_image_url.value = promotion.image_url || "";
    renderPendingUploadPreview(form.elements.promotion_image);
    updatePromotionTypeFields();
    form.elements.priority.value = promotion.priority || 0;
    form.elements.active.checked = promotion.active;
    form.elements.exclusive.checked = Boolean(promotion.exclusive);
    renderPromotionRequirements(promotion.requirements);
    promotionRequirementsDirty = false;
    $("[data-promotion-form-title]").textContent = `Editar ${promotion.name}`;
    $("[data-cancel-promotion]").classList.remove("hidden");
    form.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (!deleteButton) return;
  const promotion = promotions.find(item => item.id === deleteButton.dataset.deletePromotion);
  if (!promotion || !confirm(`¿Querés eliminar la promoción “${promotion.name}”?`)) return;
  const nextPromotions = promotions.filter(item => item.id !== promotion.id);
  try {
    await persistPromotions("Promoción eliminada.", nextPromotions);
    resetPromotionForm();
  } catch (error) {
    message("[data-promotion-message]", error.message, true);
  }
});

$("[data-cancel-promotion]").addEventListener("click", () => {
  resetPromotionForm();
  message("[data-promotion-message]", "");
});

document.querySelectorAll("[data-content-section-form]").forEach(form => {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const messageElement = form.querySelector("[data-content-message]");
    const sectionMessage = (text, isError = false) => {
      messageElement.textContent = text;
      messageElement.classList.toggle("error", isError);
    };
    if (imageOptimizationBusy) return sectionMessage("Esperá a que termine el mantenimiento de imágenes.", true);
    sectionMessage("Guardando...");
    const previousImages = [];

    if (form.matches("[data-image-settings-form]")) {
      const imageKeys = ["hero_image","editorial_main_image","editorial_small_image"];
      try {
        const { data: previous, error: previousError } = await supabase.from("site_content").select("key,value").in("key", imageKeys);
        if (previousError) throw previousError;
        previousImages.push(...(previous || []).map(row => row.value));
        for (const key of imageKeys) {
          const input = form.elements[`${key}_file`];
          const file = editedImages.get(input) || input.files[0];
          if (file) {
            form.elements[key].value = await uploadImage(file, "site");
          }
        }
      } catch (error) {
        sectionMessage(error.message, true);
        return;
      }
    }

    const records = [...form.elements]
      .filter(element => element.name && !element.name.endsWith("_file") && element.type !== "submit")
      .map(element => ({ key: element.name, value: element.value.trim() }));
    const { error } = await supabase.from("site_content").upsert(records);
    sectionMessage(error ? error.message : "Cambios guardados.", Boolean(error));
    if (!error) await cleanupPreviousImages(previousImages, records.map(row => row.value));
  });
});

initAdmin().catch(error => {
  showLogin();
  message("[data-login-message]", error.message, true);
});
