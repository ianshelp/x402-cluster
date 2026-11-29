// monitor.js
// Runs on Node.js v18+ (no external packages needed)

const CLUSTER_URL = "https://x402-cluster.ian-944.workers.dev/v1/execute";
const API_KEY = process.env.API_KEY || "sk_live_YOUR_KEY_HERE";

// Target product to monitor (using a safe-to-scrape bookstore sandbox for the demo)
const TARGET_URL = "https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html";

// The exact JSON structure we want your API to extract
const TARGET_SCHEMA = {
  product_name: "string",
  price_pounds: "number",
  in_stock: "boolean"
};

let lastKnownPrice = null;

async function checkPrice() {
  console.log(`\n[${new Date().toLocaleTimeString()}] 🔍 Scraping target URL...`);
  
  try {
    const response = await fetch(CLUSTER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${API_KEY}`
      },
      body: JSON.stringify({
        tool: "extract_dynamic_url",
        url: TARGET_URL,
        target_schema: TARGET_SCHEMA
      })
    });

    // Read headers to track your API credit usage
    const creditsCharged = response.headers.get("X-Credits-Charged-Cents");
    const creditsRemaining = response.headers.get("X-Credits-Remaining-Cents");
    
    const data = await response.json();

    if (data.error) {
      console.error("❌ API Error:", data.error);
      return;
    }

    console.log(`✅ Extraction successful! (Cost: ${creditsCharged}¢ | Remaining Balance: $${(creditsRemaining / 100).toFixed(2)})`);
    console.log("📦 Data:", data);

    // Price change alert logic
    if (lastKnownPrice === null) {
        console.log(`🎯 Initial price set to £${data.price_pounds}`);
        lastKnownPrice = data.price_pounds;
    } else if (data.price_pounds !== lastKnownPrice) {
        console.log(`🚨 ALERT! Price changed from £${lastKnownPrice} to £${data.price_pounds}!`);
        lastKnownPrice = data.price_pounds;
    } else {
        console.log(`💤 No price change detected. Standing by...`);
    }

  } catch (error) {
    console.error("❌ Failed to connect to x402-cluster:", error.message);
  }
}

// Run immediately, then check every 10 minutes (600,000 ms)
console.log("🚀 Starting 24/7 Price Monitor...");
checkPrice();
setInterval(checkPrice, 600000);