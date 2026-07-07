const express = require("express");
const Anthropic = require("@anthropic-ai/sdk");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");

const app = express();
app.use(express.json());

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const conversations = new Map();
const humanTakenOver = new Set();
const MAX_HISTORY = 20;

// ─── Configurar email ─────────────────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

// ─── Cargar inventario CSV al inicio ─────────────────────────────────────────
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
    } else {
      console.warn("⚠️ Archivo inventario.csv no encontrado");
    }
  } catch (err) {
    console.error("❌ Error cargando inventario:", err.message);
  }
}
cargarInventario();

// ─── Buscar en Shopify ────────────────────────────────────────────────────────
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

// ─── Buscar en inventario interno ────────────────────────────────────────────
function buscarEnInventario(query) {
  const palabras = query.toLowerCase().split(" ").filter(p => p.length > 2);
  const resultados = inventario.filter(item => {
    const desc = item.descripcion.toLowerCase();
    const ref = item.referencia.toLowerCase();
    return palabras.some(p => desc.includes(p) || ref.includes(p));
  });
  return resultados.slice(0, 5);
}

// ─── Enviar mensaje WhatsApp ──────────────────────────────────────────────────
async function sendWhatsAppMessage(to, text) {
  try {
    await axios.post(
      `https://graph.facebook.com/v19.0/${process.env.PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: to,
        type: "text",
        text: { body: text },
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json",
        },
      }
    );
  } catch (error) {
    console.error("❌ Error enviando mensaje WhatsApp:", JSON.stringify(error.response?.data || error.message));
  }
}

// ─── Notificar al asesor por email ───────────────────────────────────────────
async function notificarHumano(clientePhone, mensajeCliente, motivo) {
  try {
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: process.env.EMAIL_USER,
      subject: `🔔 TRANSFERENCIA REQUERIDA — Cliente +${clientePhone}`,
      html: `
        <h2>🔔 Transferencia requerida</h2>
        <p><strong>👤 Cliente:</strong> +${clientePhone}</p>
        <p><strong>💬 Mensaje:</strong> "${mensajeCliente}"</p>
        <p><strong>📋 Motivo:</strong> ${motivo}</p>
        <hr>
        <p>Escríbele directamente al cliente para atenderlo.</p>
        <p><strong>Para reanudar el bot</strong> después de atender, abre este link:<br>
        <a href="https://whatsapp-bot-production-6236.up.railway.app/reanudar/${clientePhone}">
          Reanudar bot para +${clientePhone}
        </a></p>
      `
    });
    console.log(`📧 Email de notificación enviado para cliente ${clientePhone}`);
  } catch (err) {
    console.error("❌ Error enviando email:", err.message);
  }
}

// ─── Definición de tools para Claude ─────────────────────────────────────────
const tools = [
  {
    name: "buscar_en_shopify",
    description: "Busca productos en la tienda online de Hipercentro Electrónico en Shopify. Úsala siempre que el cliente pregunte por un producto específico o una categoría.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Nombre o descripción del producto a buscar" }
      },
      required: ["query"]
    }
  },
  {
    name: "buscar_en_inventario",
    description: "Busca productos en el inventario interno de Hipercentro Electrónico. Úsala SOLO si el producto NO se encontró en Shopify.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Nombre o descripción del producto a buscar en inventario interno" }
      },
      required: ["query"]
    }
  },
  {
    name: "transferir_a_humano",
    description: "Transfiere la conversación a un asesor humano. Úsala cuando: el cliente pregunta por métodos de pago o cuentas bancarias, pide descuento o negocia precio, o el producto solo aparece en inventario interno.",
    input_schema: {
      type: "object",
      properties: {
        motivo: { type: "string", description: "Motivo de la transferencia" },
        mensaje_cliente: { type: "string", description: "Último mensaje del cliente" }
      },
      required: ["motivo", "mensaje_cliente"]
    }
  }
];

// ─── Procesar tools ───────────────────────────────────────────────────────────
async function procesarTool(toolUse, clientePhone) {
  const { name, input } = toolUse;

  if (name === "buscar_en_shopify") {
    const resultados = await buscarEnShopify(input.query);
    if (!resultados || resultados.length === 0) {
      return { encontrado: false, fuente: "shopify" };
    }
    return { encontrado: true, fuente: "shopify", productos: resultados };
  }

  if (name === "buscar_en_inventario") {
    const resultados = buscarEnInventario(input.query);
    if (!resultados || resultados.length === 0) {
      return { encontrado: false, fuente: "inventario_interno" };
    }
    return { encontrado: true, fuente: "inventario_interno", productos: resultados };
  }

  if (name === "transferir_a_humano") {
    humanTakenOver.add(clientePhone);
    await notificarHumano(clientePhone, input.mensaje_cliente, input.motivo);
    return { transferido: true };
  }

  return { error: "Tool no reconocida" };
}

// ─── Verificación del webhook ─────────────────────────────────────────────────
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
    console.log("✅ Webhook verificado");
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// ─── Recibir mensajes de WhatsApp ─────────────────────────────────────────────
app.post("/webhook", async (req, res) => {
  res.sendStatus(200);
  const message = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!message || message.type !== "text") return;

  const phone = message.from;
  const text = message.text.body;
  console.log(`📩 ${phone}: ${text}`);

  if (humanTakenOver.has(phone)) {
    console.log(`⏸️ Bot pausado para ${phone} — asesor humano atendiendo`);
    return;
  }

  if (!conversations.has(phone)) conversations.set(phone, []);
  const history = conversations.get(phone);
  history.push({ role: "user", content: text });
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);

  try {
    let messages = [...history];
    let finalReply = "";
    let iterations = 0;
    const MAX_ITERATIONS = 10;

    while (iterations < MAX_ITERATIONS) {
      iterations++;

      const response = await client.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        system: process.env.SYSTEM_PROMPT || "Eres un asistente de ventas de Hipercentro Electrónico.",
        tools: tools,
        messages: messages
      });

      if (response.stop_reason === "end_turn") {
        finalReply = response.content
          .filter(b => b.type === "text")
          .map(b => b.text)
          .join("\n");
        break;
      }

      if (response.stop_reason === "tool_use") {
        const assistantContent = response.content;
        messages.push({ role: "assistant", content: assistantContent });

        const toolResults = [];
        let transferido = false;

        for (const block of assistantContent) {
          if (block.type === "tool_use") {
            console.log(`🔧 Tool: ${block.name} | Input: ${JSON.stringify(block.input)}`);
            const result = await procesarTool(block, phone);
            console.log(`📦 Resultado: ${JSON.stringify(result)}`);

            toolResults.push({
              type: "tool_result",
              tool_use_id: block.id,
              content: JSON.stringify(result)
            });

            if (block.name === "transferir_a_humano" && result.transferido) {
              await sendWhatsAppMessage(phone, "Un momento, ya te atiendo un asesor de Hipercentro Electrónico 🙌");
              history.push({ role: "assistant", content: "Un momento, ya te atiendo un asesor de Hipercentro Electrónico 🙌" });
              transferido = true;
              break;
            }
          }
        }

        if (transferido) break;
        messages.push({ role: "user", content: toolResults });
      }
    }

    if (finalReply) {
      console.log(`🤖 Respuesta: ${finalReply.substring(0, 80)}...`);
      history.push({ role: "assistant", content: finalReply });
      await sendWhatsAppMessage(phone, finalReply);
    }

  } catch (err) {
    console.error("❌ Error:", err.message);
    await sendWhatsAppMessage(phone, "Lo siento, tuve un inconveniente. Intenta de nuevo en un momento 🙏");
  }
});

// ─── Reanudar bot ─────────────────────────────────────────────────────────────
app.post("/reanudar/:phone", (req, res) => {
  const phone = req.params.phone;
  humanTakenOver.delete(phone);
  console.log(`▶️ Bot reanudado para ${phone}`);
  res.json({ success: true, mensaje: `Bot reanudado para ${phone}` });
});

app.get("/reanudar/:phone", (req, res) => {
  const phone = req.params.phone;
  humanTakenOver.delete(phone);
  console.log(`▶️ Bot reanudado para ${phone} via GET`);
  res.send(`✅ Bot reanudado para +${phone}. Ya puede seguir respondiendo automáticamente.`);
});

app.get("/", (req, res) => res.json({
  status: "ok ✅",
  inventario_productos: inventario.length,
  bot_pausado_para: [...humanTakenOver]
}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Servidor activo en puerto ${PORT}`));
