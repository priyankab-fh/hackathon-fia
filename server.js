import express from "express";
import bodyParser from "body-parser";
import OpenAI from "openai";
import { Client } from "@opensearch-project/opensearch";
import axios from "axios";
import fs from "fs";
import { fileURLToPath } from "url";
import path from "path";

const app = express();
app.use(bodyParser.json());
app.use(express.static("public"));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Store user sessions
const userSessions = new Map();

// 🔹 Init OpenAI
const openai = new OpenAI({
  apiKey: "XXXXX",
});

// 🔹 Init OpenSearch
const osClient = new Client({
  node: "https://localhost:9200",
  auth: {
    username: "XXXX",
    password: "XXXX",
  },
  ssl: {
    rejectUnauthorized: false, // allow self-signed certs
  },
});

/**
 * Extract keywords from user query using OpenAI
 */
async function extractKeywords(query) {
  const prompt = `Extract the main food items from this query (no extra words, just food names): "${query}"`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini", // fast + cheaper
    messages: [{ role: "user", content: prompt }],
  });

  return response.choices[0].message.content.trim();
}

/**
 * Search OpenSearch items only (exclude categories/subcategories)
 */
async function searchItems(query, storeId = null) {
  console.log("Searching for items matching:", query);
  //   let keywords = query.q || "";
  const keywords = await extractKeywords(query.q);
  if (!keywords) return [];
  const result = await osClient.search({
    index: "store_sit_index",
    body: {
      size: 5,
      query: {
        nested: {
          path: "categories.subcategories.items",
          query: {
            bool: {
              must: [
                {
                  fuzzy: {
                    "categories.subcategories.items.name": {
                      value: keywords,
                      fuzziness: "AUTO",
                    },
                  },
                },
              ],
            },
          },
          inner_hits: {
            size: 5,
            _source: [
              "categories.subcategories.items.id",
              "categories.subcategories.items.name",
              "categories.subcategories.items.description",
              "categories.subcategories.items.image",
              "categories.subcategories.items.price",
            ],
          },
        },
      },
    },
  });
  // ✅ now directly use result.hits
  const hits = result.body.hits.hits;
  console.log(`Found ${hits.length} hits for "${keywords}"`);
  const items = [];
  // 🔹 Flatten items from nested structure
  hits.forEach((hit) => {
    const innerHits =
      hit.inner_hits?.["categories.subcategories.items"]?.hits?.hits || [];
    innerHits.forEach((ih) => {
      const item = {
        ...ih._source,
        storeId: hit._source.id, // Add the store ID from the parent hit
        storename: hit._source.name,
      };
      items.push(item);
    });
  });
  return items;
}

/**
 * addToCart(sessionId, { storeId, itemName, qty, price })
 */
async function addToCart(sessionId, item) {
  console.log(item.itemId);
  const items = await osClient.search({
    index: "store_sit_index",
    body: {
      query: {
        nested: {
          path: "categories.subcategories.items",
          query: {
            term: {
              "categories.subcategories.items.id": item.itemId,
            },
          },
          inner_hits: {
            _source: [
              "categories.subcategories.items.id",
              "categories.subcategories.items.name",
              "categories.subcategories.items.description",
              "categories.subcategories.items.image",
              "categories.subcategories.items.price",
            ],
          },
        },
      },
    },
  });
  const hits = items.body.hits.hits;
  console.log(`Found ${hits.length} hits for "${item.itemId}"`);
  let menu;
  hits.forEach((hit) => {
    const innerHits =
      hit.inner_hits?.["categories.subcategories.items"]?.hits?.hits || [];
    innerHits.forEach((ih) => (menu = ih._source));
  });
  console.log(menu);
  if (!menu) {
    return { success: false, error: "Item not found" };
  }
  if (!userSessions.has(sessionId)) {
    userSessions.set(sessionId, {
      cart: [],
      orderHistory: [],
      addressId: "",
      orderType: "",
      cartId: "",
    });
  }
  const session = userSessions.get(sessionId);
  const existingItem = session.cart.find(
    (cartItem) => cartItem.id === item.itemId
  );
  if (existingItem) {
    existingItem.quantity += quantity;
  } else {
    session.cart.push({
      id: menu.id,
      name: menu.name,
      price: menu.price,
      quantity: menu.quantity || 1,
      imageUrl: menu.imageUrl,
      description: menu.description,
    });
    session.cartId = item.cartId || "";
  }
  console.log({ success: true, cart: session.cart });
  return { success: true, cart: session.cart };
}

// Tool manifest (MCP-style) — OpenAI can accept such tools in 'functions' parameter
const TOOL_MANIFEST = [
  {
    name: "searchItems",
    description:
      "Find menu items across restaurants. params: { q, category, vegetarian, location, maxPrice }",
    parameters: {
      type: "object",
      properties: {
        q: { type: "string" },
        // category: { type: "string" },
        // vegetarian: { type: "boolean" },
        // location: { type: "string" },
        // maxPrice: { type: "number" },
      },
    },
  },
  {
    name: "addToCart",
    description:
      "Add an item to the user's cart. params: { sessionId, storeId, itemName, qty, price }",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        itemId: { type: "string" },
        itemName: { type: "string" },
        qty: { type: "integer" },
        price: { type: "number" },
      },
      required: ["sessionId", "itemId", "itemName", "qty"],
    },
  },
];

function updateCartWithAddress(
  sessionId,
  address,
  orderTotal,
  orderType = "delivery"
) {
  console.log("updateCartWithAddress", sessionId, address);
  console.log("usersession", userSessions);
  if (!userSessions.has(sessionId)) {
    userSessions.set(sessionId, {
      cart: [],
      orderHistory: [],
      addressId: "",
      orderType: "",
      orderTotal: 0,
    });
  }
  const session = userSessions.get(sessionId);
  console.log("get session", session);
  session.addressId = address;
  session.orderType = orderType;
  session.orderTotal = orderTotal;
  return session;
}

function updateCartId(sessionId, cartId, storeId) {
  if (!userSessions.has(sessionId)) {
    userSessions.set(sessionId, {
      cart: [],
      orderHistory: [],
      addressId: "",
      orderType: "",
      cartId: "",
      storeId: "",
    });
  }
  const session = userSessions.get(sessionId);
  session.cartId = cartId;
  session.storeId = storeId;
  console.log("updated cartId session", session);
  return session;
}

async function createCart(sessionId, storeId, orderType, token) {
  console.log("sessionId", sessionId);
  const cartData = {
    app_name: "FRANCHISE",
    online_offline: "online",
    service_type: orderType,
  };

  const headers = {
    accept: "application/json, text/plain, */*",
    "accept-language": "en-GB,en-US;q=0.9,en;q=0.8",
    "api-token": "J6WDf0ttQKGfYhQkRCjwraBS11JYuIDx",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    deviceinfo:
      '{"os":"androidWeb","version":"11.21 (0802R1)","platform":"web","platform_id":1,"product_id":"14","path":"http://localhost:8082/stoke-on-trent/test-kaavya-takeaway/ordernow"}',
    franchise: "sit-foodhub-uk.stage.t2sonline.com",
    language: "en-gb",
    locale: "united kingdom",
    passport: "1",
    store: String(storeId),
    "sec-ch-ua":
      '"Not;A=Brand";v="99", "Google Chrome";v="139", "Chromium";v="139"',
    "sec-ch-ua-mobile": "?1",
    "sec-ch-ua-platform": '"Android"',
  };

  try {
    const response = await axios.post(
      "https://sit-foodhub-uk.stage.t2sonline.com/api/consumer/cart?sid=5lpp-xzVW-lj",
      cartData,
      { headers }
    );
    return response.data;
  } catch (error) {
    console.error("Error creating cart:", error);
    throw error;
  }
}

async function addItem(
  cartId,
  itemId,
  quantity = 1,
  orderType = "delivery",
  storeId = null,
  token
) {
  console.log("addItem", cartId, itemId, quantity, orderType, storeId);
  const data = {
    quantity: quantity.toString(),
    service_type: orderType,
    basket: true,
    payment_mode: "WALLET",
  };

  const headers = {
    accept: "application/json, text/plain, */*",
    "accept-language": "en-GB,en-US;q=0.9,en;q=0.8",
    "api-token": "J6WDf0ttQKGfYhQkRCjwraBS11JYuIDx",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    deviceinfo:
      '{"os":"androidWeb","version":"11.21 (0802R1)","platform":"web","platform_id":1,"product_id":"14"}',
    franchise: "sit-foodhub-uk.stage.t2sonline.com",
    language: "en-gb",
    locale: "united kingdom",
    passport: "1",
    store: String(storeId),
  };
  console.log(
    `https://sit-foodhub-uk.stage.t2sonline.com/api/consumer/cart/${cartId}/item/${itemId}?app_name=FRANCHISE`
  );
  console.log("headers", headers);
  console.log("data", data);
  try {
    const response = await axios.post(
      `https://sit-foodhub-uk.stage.t2sonline.com/api/consumer/cart/${cartId}/item/${itemId}?app_name=FRANCHISE`,
      data,
      { headers }
    );
    return response.data;
  } catch (error) {
    // console.error("Error adding item to cart:", error);
    throw error;
  }
}

async function createWallet(walletInfo, token, sessionId) {
  const session = userSessions.get(sessionId);
  console.log("createWallet", walletInfo, session.storeId, sessionId, token);
  const headers = {
    accept: "application/json, text/plain, */*",
    "accept-language": "en-GB,en-US;q=0.9,en;q=0.8",
    "api-token": "J6WDf0ttQKGfYhQkRCjwraBS11JYuIDx",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    deviceinfo:
      '{"os":"androidWeb","version":"11.21 (0802R1)","platform":"web","platform_id":1,"product_id":"14"}',
    franchise: "sit-foodhub-uk.stage.t2sonline.com",
    language: "en-gb",
    locale: "united kingdom",
    passport: "1",
    store: String(session.storeId),
  };

  try {
    const response = await axios.put(
      `https://sit-foodhub-uk.stage.t2sonline.com/api/consumer/cart/${session.cartId}?app_name=FRANCHISE`,
      walletInfo,
      { headers }
    );
    return response.data;
  } catch (error) {
    // console.error("Error creating wallet:", error);
    throw error;
  }
}

app.post("/chat", async (req, res) => {
  const {
    message,
    sessionId = "sess1",
    userId = "U1",
    toolCall,
    addressId,
    storeId,
    walletInfo,
  } = req.body;
  const token = req.headers.authorization?.split(" ")[1] || "";
  console.log("Token:", token);
  // In-memory session state (replace with Redis/DB in production)
  if (!global.sessionState) global.sessionState = {};
  const state = global.sessionState[sessionId] || {
    expectedAction: null,
    cart: [],
    deliveryMethod: null,
    address: null,
  };

  try {
    // Save updated state
    global.sessionState[sessionId] = state;

    // --------------------------------
    // HANDLE TOOL CALLS DIRECTLY
    // --------------------------------

    if (toolCall) {
      console.log("Direct tool call:", toolCall);
      const { name, arguments: args } = toolCall;
      let toolResult;

      if (name === "addToCart") {
        if (!args.qty) {
          return res.json({
            reply: `How many ${
              args.itemName || "items"
            } would you like to add?`,
            toolCalled: name,
            needsQuantity: true, // flag for frontend to handle
          });
        }
        toolResult = addToCart(args.sessionId || sessionId, {
          itemId: args.itemId,
          itemName: args.itemName,
          qty: args.qty,
          price: args.price || 0,
        });
        return res.json({
          reply: `${args.qty} × ${
            args.itemName || ""
          } added to your cart. Would you like to search for more items? (yes/no)`,
          toolCalled: name,
          toolResult,
          nextAction: "askMoreItems", // 👈 flag to guide frontend
        });
      } else if (name === "searchItems") {
        toolResult = await searchItems(args);
        return res.json({
          reply: "Here are the items I found:",
          toolCalled: name,
          toolResult,
        });
      } else if (name === "askMoreItems") {
        const text = (message || "").toLowerCase();
        if (text.includes("yes")) {
          return res.json({
            reply: "What would you like to search for?",
            nextAction: "searchItems",
          });
        } else if (text.includes("no")) {
          return res.json({
            reply: "Would you like delivery or collection?",
            nextAction: "askDelivery",
          });
        }
      } else if (name === "askDelivery") {
        const text = (message || "").toLowerCase();
        console.log("text", text);
        const carts = userSessions.get(sessionId).cart || [];
        console.log("carts", carts);
        // get cart id
        const orderType = text.includes("delivery") ? "delivery" : "collection";
        const cartId = await createCart(sessionId, storeId, orderType, token);
        console.log("cartId", cartId);
        console.log("please", userSessions.get(sessionId));
        for (const item of carts) {
          await addItem(
            cartId.resource_id,
            item.id,
            item.quantity,
            orderType,
            storeId,
            token
          );
        }
        updateCartId(sessionId, cartId.resource_id, storeId);
        if (text.includes("delivery")) {
          return res.json({
            reply: "Please choose one of your saved addresses?",
            nextAction: "askAddress",
          });
        } else if (text.includes("collection")) {
          const orderInfo = await createWallet(walletInfo, token, sessionId);
          const orderTotal = orderInfo.basket.total.value;
          updateCartWithAddress(sessionId, "", orderTotal, "collection");
          return res.json({
            reply:
              "Okay, we'll prepare your order for collection. Would you like to confirm your order now? (yes/no)",
            nextAction: "confirmOrder",
          });
        }
      } else if (name === "askAddress") {
        console.log("address", addressId);
        const chosenAddress = addressId;
        const orderInfo = await createWallet(walletInfo, token, sessionId);
        console.log("orderInfo.basket.total:", orderInfo.basket.total);
        const orderTotal = orderInfo.basket.total.value;
        updateCartWithAddress(sessionId, chosenAddress, orderTotal);

        return res.json({
          reply: `Got it. Would you like to confirm your order now? (yes/no)`,
          nextAction: "confirmOrder",
        });
      } else if (name === "confirmOrder") {
        const text = (message || "").toLowerCase();

        if (text.includes("yes")) {
          const sessionCart = userSessions.get(sessionId) || [];
          const cart = sessionCart.cart || [];
          const subtotal = cart.reduce(
            (sum, i) => sum + i.price * i.quantity,
            0
          );
          const deliveryCharge = sessionCart.orderType === "delivery" ? 2.5 : 0; // example
          const marketPlaceFee = 0.5; // for simplicity
          const total = subtotal + deliveryCharge;

          // You can also calculate ETA if delivery
          const eta =
            sessionCart.orderType === "delivery" ? "45 mins" : "15 mins";

          state.expectedAction = "placeOrder"; // wait for final confirm click

          return res.json({
            reply:
              `Here are your order details:\n` +
              `Items: ${cart
                .map((i) => `${i.quantity}× ${i.name}`)
                .join(", ")}\n` +
              `Subtotal: £${subtotal.toFixed(2)}\n` +
              `Delivery: £${deliveryCharge.toFixed(2)}\n` +
              `Total: £${sessionCart.orderTotal}\n` +
              `cartId: ${sessionCart.cartId}\n` +
              `storeId: ${sessionCart.storeId}\n` +
              `ETA: ${eta}\n\nClick confirm to place your order.`,
            cartSummary: {
              subtotal,
              deliveryCharge,
              total: sessionCart.orderTotal,
              eta,
              cartId: sessionCart.cartId,
              storeId: sessionCart.storeId,
              marketPlaceFee,
            },
            nextAction: "placeOrder",
          });
        }

        if (text.includes("no")) {
          return res.json({
            reply: "Would you like to search for more items instead? (yes/no)",
            nextAction: "askMoreItems",
          });
        }
        // Reset cart session
        // if (text.includes("reset")) {

        // return res.json({
        //   reply:
        //     "Your cart has been reset. Would you like to search for items?",
        //   nextAction: "searchItems",
        // });
        // }
      } else {
        toolResult = { error: "unknown tool" };
      }
    }

    // --------------------------------
    // FALLBACK → use OpenAI to decide
    // --------------------------------
    // 1) Ask the model what to do (use function calling)
    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content:
            "You are FoodHub assistant. Use the provided tools for searching menus, cart operations, address validation and placing orders. Respond with either a tool call or a final message.",
        },
        { role: "user", content: message },
      ],
      functions: TOOL_MANIFEST,
      // let the model decide
      function_call: "auto",
    });

    const choice = response.choices?.[0];
    // // if model decided to call a function:
    if (choice?.message?.function_call) {
      const fn = choice.message.function_call;
      const fnName = fn.name;
      const args = JSON.parse(fn.arguments || "{}");
      console.log("Function call:", fnName, args);
      // run the matching tool
      let toolResult;
      if (fnName === "searchItems") {
        toolResult = await searchItems(args);
        console.log("Matched Items:", toolResult);
      } else if (fnName === "addToCart") {
        toolResult = addToCart(args.sessionId || sessionId, {
          itemId: args.itemId,
          itemName: args.itemName,
          qty: args.qty || 1,
          price: args.price || 0,
        });
        state.expectedAction = "askMoreItems";
      } else {
        toolResult = { error: "unknown tool" };
      }

      //   else if (fnName === "getCart") {
      //     toolResult = getCart(args.sessionId || sessionId);
      //   } else if (fnName === "validateAddress") {
      //     toolResult = await validateAddress(args.address);
      //   } else if (fnName === "placeOrder") {
      //     toolResult = await placeOrder(
      //       args.sessionId || sessionId,
      //       args.userDetails
      //     );
      //   } else if (fnName === "recommendSimilar") {
      //     toolResult = await recommendSimilar(args.text);
      //   }

      return res.json({
        reply: `${fnName} executed`,
        toolCalled: fnName,
        toolResult,
      });
    } else {
      return res.json({
        reply: choice?.message?.content || "Sorry, I couldn't help.",
      });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/cart/:sessionId", (req, res) => {
  const { sessionId } = req.params;

  if (!userSessions.has(sessionId)) {
    return res.json({
      cart: [],
      message: "Cart is empty",
    });
  }

  const session = userSessions.get(sessionId);
  return res.json({
    cart: session.cart || [],
    addressId: session.addressId || "",
    orderType: session.orderType || "",
    message: session.cart?.length
      ? `Cart has ${session.cart.length} items`
      : "Cart is empty",
  });
});

app.get("/weekly/report", async (req, res) => {
  try {
    const metricsPath = path.join(__dirname, "metrics_rules.csv");
    const weekDataPath = path.join(__dirname, "weekJson.json");

    const metricsCSV = fs.readFileSync(metricsPath, "utf8");
    const weekData = JSON.parse(fs.readFileSync(weekDataPath, "utf8"));
    // --- Build the prompt ---
    // 👇 We explicitly include the word "JSON" so OpenAI accepts response_format: json_object
    const prompt = `
You are a Restaurant Business Performance Coach.

CSV (scoring rules):
${metricsCSV}

Weekly Data:
${JSON.stringify(weekData, null, 2)}

TASK:
1️⃣ Calculate total Health Score (0–100) using the CSV rules.
2️⃣ For each metric give:
    • metric_name
    • score
    • status label (Excellent / Good / Needs Improvement / Critical)
    • suggestion (business friendly)
3️⃣ Provide:
    • key_observations  (3–5 bullet points)
    • strategic_recommendations (3–5 bullet points)
    • this_week_priority (1–2 bullet points)
    • how_to_improve (3–5 bullet points)

⚠️ IMPORTANT: Return the result **strictly as a valid JSON object** 
matching this exact schema:

{
  "health_score": number,
  "per_metric_analysis": [
    { "metric_name": string, "score": number, "status": string, "suggestion": string }
  ],
  "key_observations": [string],
  "strategic_recommendations": [string],
  "this_week_priority": [string],
  "how_to_improve": [string]
}
`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4.1-mini", // ✅ fast and supports JSON response_format
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: prompt }],
    });

    // --- 4️⃣ Parse & return JSON directly ---
    const report = JSON.parse(completion.choices[0].message.content);
    console.log(typeof report);
    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.listen(3000, () =>
  console.log("🚀 FoodHub server started on http://localhost:3000")
);
