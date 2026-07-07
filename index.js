const express = require("express");
const Anthropic = require("@anthropic-ai/sdk");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const conversations = new Map();
const humanTakenOver = new Set();
const MAX_HISTORY = 20;

let inventario = [];
function cargarInventario() {
  try {
    const csvPath = path.join(__dirname, "inventario.csv");
    if (fs.existsSync(csvPath)) {
      const content = fs.readFileSync(csvPath, "utf8");
      const lines = content.split("\n").slice(1);
      inventario = lines
        .filter(line => line.trim())
        .map(line => {
          const commaIndex = line.indexOf(",");
          if (commaIndex === -1) return null;
          const referencia = line.substring(0, commaIndex).trim();
          const descripcion = line.substring(commaIndex + 1).trim().replace(/^"|"$/g, "");
          return { referencia, descripcion };
        })
        .filter(Boolean);
      console.log(`✅ Inventario cargado: ${inventario.length} productos`);
    }
  } catch (err) {
    console.error("❌ Error cargando inventario:", err.message);
  }
}
cargarInventario();

async function buscarEnShopify(query) {
  try {
    const response = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2024-01/products.json`,
      {
        params: { title: query, limit: 5 },
        headers: {
          "X-Shopify-Access-Token": process.env.SHOPIFY_TOKEN,
          "Content-Type": "application/json"
        }
      }
    );
    const products = response.data.products;
    if (!products || products.length === 0) return null;
    return products.map(p => ({
      nombre: p.title,
      precio: p.variants?.[0]?.price || "Consultar",
      url: `https://hipercentroelectronico.com/products/${p.handle}`,
      disponible: (p.variants?.[0]?.inventory_quantity || 0) > 0
    }));
  } catch (err) {
    console.error("❌ Error Shopify:", err.response?.data || err.message);
    return null;
  }
}

function buscarEnInventario(query) {
  const palabras = query.toLowerCase().split(" ").filter(p => p.length > 2);
  const resultados = inventario.filter(item => {
    const desc = item.descripcion.toLowerCase();
    const ref = item.referencia.toLowerCase();
    return palabras.some(p => desc.includes(p) || ref.includes(p));
  });
  return resultados.slice(0, 5);
}

async function sendWhatsAppMessage(to, text) {
  try {
    await axios.post(
      `https://graph.facebook.com/v19.0/${process.env.PHONE_NUMBER_ID}/messages`,
      { messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { body: text } },
      { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("❌ Error WhatsApp:", JSON.stringify(error.response?.data || error.message));
  }
}

async function notificarHumano(clientePhone, mensajeCliente, motivo) {
  try {
    await axios.post(
      "https://api.resend.com/emails",
      {
        from: "onboarding@resend.dev",
        to: process.env.EMAIL_USER,
        subject: `🔔 TRANSFERENCIA — Cliente +${clientePhone}`,
        html: `<h2>🔔 Transferencia requerida</h2>
          <p><strong>Cliente:</strong> +${clientePhone}</p>
          <p><strong>Mensaje:</strong> "${mensajeCliente}"</p>
          <p><strong>Motivo:</strong> ${motivo}</p>
          <hr>
          <p><a href="https://whatsapp-bot-production-6236.up.railway.app/reanudar/${clientePhone}">▶️ Reanudar bot para +${clientePhone}</a></p>`
      },
      { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" } }
    );
    console.log(`📧 Email enviado para cliente ${clientePhone}`);
  } catch (err) {
    console.error("❌ Error email:", err.response?.data || err.message);
  }
}

const tools = [
  {
    name: "buscar_en_shopify",
    description: "Busca productos en la tienda online de Hipercentro Electrónico en Shopify.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
  },
  {
    name: "buscar_en_inventario",
    description: "Busca en el inventario interno. Úsala SOLO si el producto NO se encontró en Shopify.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
  },
  {
    name: "transferir_a_humano",
    description: "Transfiere a un asesor humano cuando el cliente pide descuento, pregunta por pagos, o el producto solo está en inventario interno.",
    input_schema: { type: "object", properties: { motivo: { type: "string" }, mensaje_cliente: { type: "string" } }, required: ["motivo", "mensaje_cliente"] }
  }
];

async function procesarTool(toolUse, clientePhone) {
  const { name, input } = toolUse;
  if (name === "buscar_en_shopify") {
    const r = await buscarEnShopify(input.query);
    return r ? { encontrado: true, fuente: "shopify", productos: r } : { encontrado: false, fuente: "shopify" };
  }
  if (name === "buscar_en_inventario") {
    const r = buscarEnInventario(input.query);
    return r.length ? { encontrado: true, fuente: "inventario_interno", productos: r } : { encontrado: false, fuente: "inventario_interno" };
  }
  if (name === "transferir_a_humano") {
    humanTakenOver.add(clientePhone);
    await notificarHumano(clientePhone, input.mensaje_cliente, input.motivo);
    return { transferido: true };
  }
  return { error: "Tool no reconocida" };
}

app.get("/webhook", (req, res) => {
  const { "hub.mode": mode, "hub.verify_token": token, "hub.challenge": challenge } = req.query;
  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
    console.log("✅ Webhook verificado");
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

app.post("/webhook", async (req, res) => {
  res.sendStatus(200);
  const message = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!message || message.type !== "text") return;
  const phone = message.from;
  const text = message.text.body;
  console.log(`📩 ${phone}: ${text}`);
  if (humanTakenOver.has(phone)) {
    console.log(`⏸️ Bot pausado para ${phone}`);
    return;
  }
  if (!conversations.has(phone)) conversations.set(phone, []);
  const history = conversations.get(phone);
  history.push({ role: "user", content: text });
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
  try {
    let messages = [...history];
    let finalReply = "";
    for (let i = 0; i < 10; i++) {
      const response = await client.messages.create({
        model: "claude-sonnet-4-6", max_tokens: 1024,
        system: process.env.SYSTEM_PROMPT || "Eres un asistente de ventas de Hipercentro Electrónico.",
        tools, messages
      });
      if (response.stop_reason === "end_turn") {
        finalReply = response.content.filter(b => b.type === "text").map(b => b.text).join("\n");
        break;
      }
      if (response.stop_reason === "tool_use") {
        const ac = response.content;
        messages.push({ role: "assistant", content: ac });
        const toolResults = [];
        let transferido = false;
        for (const block of ac) {
          if (block.type === "tool_use") {
            console.log(`🔧 Tool: ${block.name}`);
            const result = await procesarTool(block, phone);
            console.log(`📦 Resultado: ${JSON.stringify(result)}`);
            toolResults.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(result) });
            if (block.name === "transferir_a_humano" && result.transferido) {
              await sendWhatsAppMessage(phone, "Un momento, ya te atiendo un asesor de Hipercentro Electrónico 🙌");
              history.push({ role: "assistant", content: "Un momento, ya te atiendo un asesor 🙌" });
              transferido = true; break;
            }
          }
        }
        if (transferido) break;
        messages.push({ role: "user", content: toolResults });
      }
    }
    if (finalReply) {
      console.log(`🤖 ${finalReply.substring(0, 80)}...`);
      history.push({ role: "assistant", content: finalReply });
      await sendWhatsAppMessage(phone, finalReply);
    }
  } catch (err) {
    console.error("❌ Error:", err.message);
    await sendWhatsAppMessage(phone, "Lo siento, tuve un inconveniente 🙏");
  }
});

app.post("/reanudar/:phone", (req, res) => {
  humanTakenOver.delete(req.params.phone);
  console.log(`▶️ Bot reanudado para ${req.params.phone}`);
  res.json({ success: true });
});

app.get("/reanudar/:phone", (req, res) => {
  humanTakenOver.delete(req.params.phone);
  console.log(`▶️ Bot reanudado para ${req.params.phone}`);
  res.send(`✅ Bot reanudado para +${req.params.phone}`);
});

app.get("/", (req, res) => res.json({ status: "ok ✅", inventario: inventario.length, pausado: [...humanTakenOver] }));

app.listen(process.env.PORT || 3000, () => console.log(`🚀 Servidor activo`));
