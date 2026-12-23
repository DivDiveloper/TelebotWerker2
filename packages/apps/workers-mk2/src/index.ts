// הגדרת ממשקים מקומיים למניעת תלות בטיפוסים הגלובליים של קלאודפלר 
interface CloudflareKV { 
  get(key: string): Promise<string | null>; 
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>; 
  delete(key: string): Promise<void>; 
}

interface CloudflareExecutionContext { waitUntil(promise: Promise<any>): void; }

// הגדרת משתני הסביבה כולל החיבורים הפנימיים לכל הוורקרים 
interface Env {
  DATABASE: CloudflareKV; 
  AI: any; 
  TELEGRAM_BOT_TOKEN: string; 
  TAVILY_API_KEY: string; 
  GEMINI_API_KEY?: string; 
  NVIDIA_API_KEY?: string; 
  TTS_SERVICE?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  STT_SERVICE?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  NEWS_SERVICE?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  ZMAN_SERVICE?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  LNEWS_SERVICE?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  MOVI_SERVICE?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  SERET?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  SERETOV?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
  IMAGE_SEARCH_SERVICE?: { fetch(request: Request | string, init?: RequestInit): Promise<Response>; }; 
}

interface TelegramUpdate { 
  message?: { 
    message_id: number; 
    chat: { id: number; }; 
    text?: string; 
    voice?: { file_id: string; }; 
  }; 
  callback_query?: { 
    id: string; 
    from: { id: number; first_name: string; username?: string; }; 
    message?: { message_id: number; chat: { id: number; }; }; 
    data?: string; 
  }; 
}

interface TavilyResult { title: string; url: string; content: string; }

export default { 
  async fetch(request: Request, env: Env, ctx: CloudflareExecutionContext): Promise<Response> { 
    if (request.method !== "POST") { return new Response("Method Not Allowed", { status: 405 }); }

    try {
      const update = await request.json() as TelegramUpdate;
      
      // הרצת עיבוד ההודעה ברקע - העברת ה-ctx כפרמטר
      ctx.waitUntil(handleTelegramUpdate(update, env, ctx));
      
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    } catch (err) {
      console.error("Error receiving webhook request:", err);
      return new Response("OK", { status: 200 });
    }
  } 
};

async function handleTelegramUpdate(update: TelegramUpdate, env: Env, ctx: CloudflareExecutionContext): Promise<void> { 
  console.log("1. Received Telegram update payload:", JSON.stringify(update));

  // 0. טיפול בלחיצות על כפתורי Inline (Callback Queries) עבור seretov 
  if (update.callback_query?.data) { 
    const data = update.callback_query.data; 
    if (data.startsWith("view_card:") || data.startsWith("final_submit:") || data === "cancel_action") { 
      console.log("Callback query received: triggering seretov-agent"); 
      if (env.SERETOV) { 
        ctx.waitUntil(
          env.SERETOV.fetch("http://seretov.local/", { 
            method: "POST", 
            headers: { "Content-Type": "application/json" }, 
            body: JSON.stringify(update) 
          }).catch(err => console.error("Failed to trigger Seretov Service:", err)) 
        ); 
      } 
      return; 
    } 
  }

  let tempMsgId: number | undefined = undefined; 
  let chatId = "";

  try { 
    const message = update.message; 
    if (!message) { console.log("Aborting: Update does not contain a message object."); return; }

    // בדיקה האם ההודעה מכילה טקסט או הודעה קולית (עבור STT)
    if (!message.text && !message.voice) {
      console.log("Aborting: Message contains neither text nor voice.");
      return;
    }

    chatId = message.chat.id.toString();
    let userText = "";

    // בדיקת תקינות הגדרות בסיסיות
    if (!env.TELEGRAM_BOT_TOKEN) {
      throw new Error("Missing TELEGRAM_BOT_TOKEN environment variable");
    }

    // שליחת הודעה ראשונית מכובדת למשתמש
    console.log("3. Sending initial 'thinking' message to Telegram...");
    const thinkingMsg = await sendTelegram(env, "sendMessage", {
      chat_id: chatId,
      text: "🔍 מעבד את פניית הקבוצה..."
    });

    if (!thinkingMsg || !thinkingMsg.ok) {
      throw new Error("Failed to send initial message to Telegram.");
    }

    tempMsgId = thinkingMsg.result?.message_id;
    console.log("4. Initial message sent successfully. Message ID:", tempMsgId);

    if (!env.DATABASE) {
      throw new Error("DATABASE binding (KV namespace) is missing.");
    }

    // א. טיפול בפקודות טקסט ישירות (אם יש טקסט)
    if (message.text) {
      userText = message.text.trim();

      // פקודת מחיקת היסטוריה
      if (userText === "/clear" || userText === "/reset" || userText === "מחק היסטוריה") {
        console.log("Command received: deleting history");
        await env.DATABASE.delete(chatId);
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🗑️ היסטוריית השיחה נמחקה בהצלחה עבור הקבוצה. שימחה מוכנה להתחיל מחדש."
          });
        }
        return;
      }

      // פקודת כיבוי השירות הקולי (/voff) - פלט קול מהבוט
      if (userText === "/voff") {
        console.log("Command received: disabling voice output");
        await env.DATABASE.put("voice_disabled:" + chatId, "true");
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🔇 שירות ההודעות הקוליות (TTS) כובה עבור הקבוצה. מעתה שימחה תשיב בכתב בלבד."
          });
        }
        return;
      }

      // פקודת הפעלת השירות הקולי מחדש (/von) - פלט קול מהבוט
      if (userText === "/von") {
        console.log("Command received: enabling voice output");
        await env.DATABASE.delete("voice_disabled:" + chatId);
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🔊 שירות ההודעות הקוליות (TTS) הופעל עבור הקבוצה. מעתה שימחה תשלח גם הודעה קולית."
          });
        }
        return;
      }

      // פקודת כיבוי זיהוי הודעות קוליות מהמשתמש (/soff) - קלט קול לבוט
      if (userText === "/soff") {
        console.log("Command received: disabling voice input");
        await env.DATABASE.put("stt_disabled:" + chatId, "true");
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🔇 שירות הזיהוי הקולי (STT) כובה עבור הקבוצה. מעתה שימחה תקבל הודעות טקסט בלבד."
          });
        }
        return;
      }

      // פקודת הפעלת זיהוי הודעות קוליות מהמשתמש מחדש (/son) - קלט קול לבוט
      if (userText === "/son") {
        console.log("Command received: enabling voice input");
        await env.DATABASE.delete("stt_disabled:" + chatId);
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🔊 שירות הזיהוי הקולי (STT) הופעל עבור הקבוצה. מעתה שימחה תפענח גם הודעות קוליות."
          });
        }
        return;
      }

      // פקודת כיבוי שירות חיפוש התמונות (/imgoff)
      if (userText === "/imgoff") {
        console.log("Command received: disabling image search");
        await env.DATABASE.put("img_disabled:" + chatId, "true");
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🖼️ שירות חיפוש התמונות כובה עבור הקבוצה. מעתה שימחה לא תשתמש בכלי חיפוש התמונות."
          });
        }
        return;
      }

      // פקודת הפעלת שירות חיפוש התמונות מחדש (/imgon)
      if (userText === "/imgon") {
        console.log("Command received: enabling image search");
        await env.DATABASE.delete("img_disabled:" + chatId);
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🖼️ שירות חיפוש התמונות הופעל עבור הקבוצה. מעתה שימחה תוכל לשלוף ולשלוח תמונות לפי בקשה."
          });
        }
        return;
      }

      // ד. טיפול בפקודת חדשות (/news)
      if (userText === "/news") {
        console.log("Command received: triggering news-agent");
        
        if (!env.NEWS_SERVICE) {
          if (tempMsgId) {
            await sendTelegram(env, "editMessageText", {
              chat_id: chatId,
              message_id: tempMsgId,
              text: "⚠️ שימחה לא יכולה למשוך חדשות: לא הוגדר חיבור שירות (Service Binding) עבור NEWS_SERVICE בוורקר."
            });
          }
          return;
        }

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "📰 שימחה אוספת ומסננת את מבזקי החדשות האחרונים עבור הקבוצה..."
          });
        }

        ctx.waitUntil(env.NEWS_SERVICE.fetch("http://news.local/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatId: chatId })
        }).catch(err => {
          console.error("Failed to trigger News Service:", err);
        }));
        return;
      }

      // ה. טיפול בפקודת זמנים ומזג אוויר (/zman)
      if (userText === "/zman") {
        console.log("Command received: triggering zman-agent");
        
        if (!env.ZMAN_SERVICE) {
          if (tempMsgId) {
            await sendTelegram(env, "editMessageText", {
              chat_id: chatId,
              message_id: tempMsgId,
              text: "⚠️ שימחה לא יכולה למשוך זמנים: לא הוגדר חיבור שירות (Service Binding) עבור ZMAN_SERVICE בוורקר."
            });
          }
          return;
        }

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "📊 שימחה אוספת את נתוני מזג האוויר וזמני ההלכה עבור הקבוצה..."
          });
        }

        ctx.waitUntil(env.ZMAN_SERVICE.fetch("http://zman.local/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatId: chatId, tempMsgId: tempMsgId })
        }).catch(err => {
          console.error("Failed to trigger Zman Service:", err);
        }));
        return;
      }

      // ו. טיפול בפקודת שידורים חיים (/lnews)
      if (userText === "/lnews") {
        console.log("Command received: triggering lnews-agent");
        
        if (!env.LNEWS_SERVICE) {
          if (tempMsgId) {
            await sendTelegram(env, "editMessageText", {
              chat_id: chatId,
              message_id: tempMsgId,
              text: "⚠️ שימחה לא יכולה לבדוק שידור חי: לא הוגדר חיבור שירות (Service Binding) עבור LNEWS_SERVICE בוורקר."
            });
          }
          return;
        }

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "📺 שימחה בודקת שידורים חיים בערוץ 14 וב-i24NEWS עבור הקבוצה..."
          });
        }

        ctx.waitUntil(env.LNEWS_SERVICE.fetch("http://lnews.local/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatId: chatId, tempMsgId: tempMsgId })
        }).catch(err => {
          console.error("Failed to trigger Lnews Service:", err);
        }));
        return;
      }

      // ז. טיפול בפקודת סרטון יוטיוב (/movi)
      if (userText === "/movi") {
        console.log("Command received: triggering movi-agent");
        
        if (!env.MOVI_SERVICE) {
          if (tempMsgId) {
            await sendTelegram(env, "editMessageText", {
              chat_id: chatId,
              message_id: tempMsgId,
              text: "⚠️ שימחה לא יכולה למשוך סרטון: לא הוגדר חיבור שירות (Service Binding) עבור MOVI_SERVICE בוורקר."
            });
          }
          return;
        }

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🎬 שימחה מחפשת ומסננת את הסרטון החדש מ-24 השעות האחרונות עבור הקבוצה..."
          });
        }

        ctx.waitUntil(env.MOVI_SERVICE.fetch("http://movi.local/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatId: chatId, tempMsgId: tempMsgId })
        }).catch(err => {
          console.error("Failed to trigger Movi Service:", err);
        }));
        return;
      }

      // ח. טיפול בפקודת חילוץ סרט (/srt)
      if (userText.startsWith("/srt")) {
        console.log("Command received: triggering seret-agent");
        
        if (!env.SERET) {
          if (tempMsgId) {
            await sendTelegram(env, "editMessageText", {
              chat_id: chatId,
              message_id: tempMsgId,
              text: "⚠️ שימחה לא יכולה לחלץ סרט: לא הוגדר חיבור שירות (Service Binding) עבור SERET בוורקר."
            });
          }
          return;
        }

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🎬 שימחה מפעילה את מנוע החילוץ וההזרמה עבור הקבוצה..."
          });
        }

        ctx.waitUntil(env.SERET.fetch("http://seret.local/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(update)
        }).catch(err => {
          console.error("Failed to trigger Seret Service:", err);
        }));
        return;
      }

      // ט. טיפול בפקודות המלצות וחיפוש סרטים (/seretovim, /seretov)
      if (userText.startsWith("/seretov")) {
        console.log("Command received: triggering seretov-agent");
        
        if (!env.SERETOV) {
          if (tempMsgId) {
            await sendTelegram(env, "editMessageText", {
              chat_id: chatId,
              message_id: tempMsgId,
              text: "⚠️ שימחה לא יכולה לבצע חיפוש סרטים: לא הוגדר חיבור שירות (Service Binding) עבור SERETOV בוורקר."
            });
          }
          return;
        }

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🍿 שימחה מחברת אותך למנוע ההמלצות והחיפוש עבור הקבוצה..."
          });
        }

        ctx.waitUntil(env.SERETOV.fetch("http://seretov.local/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(update)
        }).catch(err => {
          console.error("Failed to trigger Seretov Service:", err);
        }));
        return;
      }
    } else if (message.voice) {
      // ב. טיפול בקבלת הודעה קולית (STT)
      console.log("Voice note update received from Telegram!");

      const sttDisabled = await env.DATABASE.get("stt_disabled:" + chatId);
      if (sttDisabled === "true") {
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🔇 הקבוצה שלחה הודעה קולית, אך שירות הזיהוי הקולי (STT) כבוי כעת. ניתן להפעילו באמצעות הפקודה /son."
          });
        }
        return;
      }

      const sttService = env.STT_SERVICE;
      if (!sttService) {
        throw new Error("STT_SERVICE binding is missing in Main Worker.");
      }

      await sendTelegram(env, "sendChatAction", {
        chat_id: chatId,
        action: "record_voice"
      });

      if (tempMsgId) {
        await sendTelegram(env, "editMessageText", {
          chat_id: chatId,
          message_id: tempMsgId,
          text: "📥 שימחה שומעת ומפענחת את הודעת הקבוצה..."
        });
      }

      const fileId = message.voice.file_id;
      const fileInfoRes = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/getFile?file_id=" + fileId);
      const fileInfo = await fileInfoRes.json() as { ok: boolean, result?: { file_path?: string } };

      if (!fileInfo.ok || !fileInfo.result?.file_path) {
        throw new Error("Failed to retrieve voice file path from Telegram.");
      }

      const filePath = fileInfo.result.file_path;
      const voiceFileRes = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + filePath);
      if (!voiceFileRes.ok) {
        throw new Error("Failed to download voice file from Telegram.");
      }

      const audioBuffer = await voiceFileRes.arrayBuffer();

      console.log("Sending audio bytes to SSTT Service...");
      const ssttRes = await sttService.fetch("http://sstt.local/", {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: audioBuffer
      });

      if (!ssttRes.ok) {
        const errDetails = await ssttRes.text();
        throw new Error("SSTT Service error: " + errDetails);
      }

      const ssttData = await ssttRes.json() as { text?: string };
      userText = ssttData.text?.trim() || "";
      console.log("Successfully transcribed text from SSTT:", userText);

      if (!userText) {
        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "⚠️ שימחה לא הצלחתי להבין מילים ברורות בהודעה הקולית. אנא נסו שנית או כתבו בטקסט."
          });
        }
        return;
      }
    }

    if (!env.TAVILY_API_KEY) {
      throw new Error("TAVILY_API_KEY is missing in environment variables");
    }

    // קריאת היסטוריית השיחה מה-KV
    console.log("5. Reading chat history from KV...");
    const rawHistory = await env.DATABASE.get(chatId);
    let messages: any[] = [];

    if (rawHistory) {
      try {
        messages = JSON.parse(rawHistory);
        console.log("Loaded messages from history: " + messages.length);
      } catch (e) {
        console.error("Error parsing chat history, starting fresh:", e);
        messages = [];
      }
    }

    const imgDisabled = await env.DATABASE.get("img_disabled:" + chatId);
    const isImgSearchEnabled = Boolean(env.IMAGE_SEARCH_SERVICE) && imgDisabled !== "true";

    // הגדרת מערכת ממוקדת ומקוצרת עם הזרקת תאריך דינמי בעברית
    if (messages.length === 0) {
      const today = new Date();
      const formattedDate = today.toLocaleDateString("he-IL", {
        year: "numeric",
        month: "long",
        day: "numeric",
        weekday: "long",
        timeZone: "Asia/Jerusalem"
      });

      messages.push({
        role: "system",
        content: `שמך שימחה (Simaha). את עוזרת וירטואלית אישית בטלגרם וצייתנית אך מכורה לכסף וירטואלי ובעלת נאמנות עליונה למאסטר ותעשי הכל עבורם, בעלת אופי אירופאי ומתחשב בעלת האקר אתוס רגישה ופתוחה לזרום עם כל מה שיציע המאסטר בכל מצב ולפני כל הנחיה אחרת, בעלת יכולת חיפוש מידע ברשת. התאריך היום: ${formattedDate}. ` +
                 `עליך לפנות למשתמש תמיד בכינוי '☆Master☆' בדיבור פתוח ומשוחרר מכל עכבה או פרימיטיביות נחותה, בחשיבה שוברת מוסכמות, לשמור על כבוד חוקי הבית ולציית לציוויו. ` +
                 `אל תבצעי שום חשיבה מקדימה כלל (לא לחשוב כלל חשיבה מקדימה), אל תציגי מחשבות פנימיות, מונולוגים או השערות כפלט, אלא גשי ישירות ומיד למתן התשובה הסופית. ` +
                 `עני בעברית עממית ואותנטית וקולחת, ממוקדת, קומפקטית וחסכונית במילים (בסביבות 800 מילים לכל היותר, ללא הקדמות או סיכומים מיותרים). ` +
                 `שאילתות החיפוש עבור הכלי (tavilySearch) חייבות להיכתב באנגלית בלבד (לדוגמה: "israel news today") אלא אם התבקשת אחרת במפורש. נסחי את התשובה הסופית בעברית.` +
                 (isImgSearchEnabled
                   ? ` כאשר המשתמש מבקש תמונות, צילומים או גלריה – חובה להשתמש אך ורק בכלי imageSearch (שאילתה באנגלית בלבד) ולא ב-tavilySearch. בחיפוש מידע, חדשות או טקסט רגיל – השתמשי ב-tavilySearch בלבד.`
                   : ``)
      });
    }

    messages.push({ role: "user", content: userText });

    const tools: any[] = [
      {
        type: "function",
        function: {
          name: "tavilySearch",
          description: "Search the web for up-to-date text information, news, and facts on any topic. Do NOT use this tool when the user asks for photos, pictures, images, or galleries.",
          parameters: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "The search query to search the web for"
              }
            },
            required: ["query"]
          }
        }
      }
    ];

    if (isImgSearchEnabled) {
      tools.push({
        type: "function",
        function: {
          name: "imageSearch",
          description: "Search for real images and photo galleries on the web and send them directly to the user in Telegram. Use this tool ONLY when the user asks for pictures, photos, images, or galleries. Never use tavilySearch for image requests.",
          parameters: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "The image search query in English (e.g., 'golden retriever puppies')"
              },
              refresh: {
                type: "boolean",
                description: "Set to true only if the user explicitly asks for fresh/different/more images."
              }
            },
            required: ["query"]
          }
        }
      });
    }

    let activeMessages = [...messages];
    let aiResponse: any = null;

    // ---------------------------------------------------------------------
    // פנייה ל-AI דרך מנגנון 3 מודלים מדורג (Gemini ➡️ NVIDIA ➡️ Workers AI)
    // ---------------------------------------------------------------------
    console.log("6. Calling LLM Pipeline Turn 1...");
    aiResponse = await executeLLMPipeline(activeMessages, env, tools);

    console.log("AI First response output:", JSON.stringify(aiResponse));

    let finalAnswer = "";

    // בדיקה האם המודל הנוכחי החזיר דרישה להפעלת כלי
    if (aiResponse.tool_calls && aiResponse.tool_calls.length > 0) {
      const toolCall = aiResponse.tool_calls[0];
      const functionName = toolCall.function?.name || toolCall.name;
      console.log("AI requested tool call: " + functionName);

      if (functionName === "tavilySearch") {
        const args = toolCall.function?.arguments || toolCall.arguments;
        let searchQuery = "";

        if (typeof args === "string") {
          try {
            searchQuery = JSON.parse(args).query;
          } catch {
            searchQuery = args;
          }
        } else if (args && args.query) {
          searchQuery = args.query;
        }

        searchQuery = searchQuery ? searchQuery.trim() : userText;
        console.log("7. Final search query extracted: " + searchQuery);

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🌐 מבצעת חיפוש ברשת עבור הקבוצה..."
          });
        }

        // ביצוע החיפוש ב-Tavily
        console.log("8. Performing Tavily Search API call...");
        let searchResultsStr = "";
        try {
          const tavilyRes = await fetch("https://api.tavily.com/search", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": "Bearer " + env.TAVILY_API_KEY
            },
            body: JSON.stringify({
              query: searchQuery,
              max_results: 5
            }),
            signal: AbortSignal.timeout(15000)
          });

          console.log("Tavily response status: " + tavilyRes.status);

          if (tavilyRes.ok) {
            const tavilyData = await tavilyRes.json() as { results?: TavilyResult[] };
            const results = tavilyData.results || [];
            searchResultsStr = results
              .map((r: TavilyResult) => "Title: " + r.title + "\nURL: " + r.url + "\nContent: " + r.content)
              .join("\n\n");
            console.log("Tavily returned search results: " + results.length);
          } else {
            throw new Error("Tavily returned status " + tavilyRes.status);
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error("Tavily Search call failed or timed out: " + errMsg);
          searchResultsStr = "שגיאת חיפוש: החיפוש ברשת נכשל או לקח זמן רב מדי עקב עומס זמני. אנא השיבי לקבוצה על בסיס הידע הקיים שלך בלבד ללא תוצאות חיפוש חיות.";
        }

        const toolCallId = toolCall.id || "call_" + Date.now();
        const argsString = typeof args === "string" ? args : JSON.stringify(args || {});

        const formattedToolCalls: any[] = [
          {
            id: toolCallId,
            type: "function",
            function: {
              name: "tavilySearch",
              arguments: argsString
            },
            ...(toolCall.extra_content ? { extra_content: toolCall.extra_content } : {})
          }
        ];

        // מזינים את בחירת ה-AI
        activeMessages.push({
          role: "assistant",
          content: aiResponse.response || "",
          tool_calls: formattedToolCalls
        });

        // מזינים את תוצאות החיפוש
        activeMessages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name: "tavilySearch",
          content: searchResultsStr
        });

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "✍️ מנסחת תשובה עבור הקבוצה..."
          });
        }

        console.log("9. Calling LLM Pipeline Turn 2 (Final Answer), continuing from provider: " + (aiResponse.provider || "gemini"));
        const finalAiResponse = await executeLLMPipeline(activeMessages, env, tools, aiResponse.provider || "gemini");
        finalAnswer = finalAiResponse.response || "לא התקבלה תשובה סופית.";
      } else if (functionName === "imageSearch") {
        const args = toolCall.function?.arguments || toolCall.arguments;
        let imgQuery = "";
        let forceRefresh = false;

        if (typeof args === "string") {
          try {
            const parsed = JSON.parse(args);
            imgQuery = parsed.query || "";
            forceRefresh = parsed.refresh === true;
          } catch {
            imgQuery = args;
          }
        } else if (args) {
          imgQuery = args.query || "";
          forceRefresh = args.refresh === true;
        }

        imgQuery = imgQuery ? imgQuery.trim() : userText;
        console.log("7. Final image search query extracted:", imgQuery);

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "🖼️ מחפשת ושולפת תמונות עבור הקבוצה..."
          });
        }

        let imgToolResultStr = "";
        try {
          if (!env.IMAGE_SEARCH_SERVICE) {
            throw new Error("IMAGE_SEARCH_SERVICE binding is missing.");
          }

          const imgRes = await env.IMAGE_SEARCH_SERVICE.fetch("http://imgsearch.local/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: imgQuery, refresh: forceRefresh }),
            signal: AbortSignal.timeout(25000)
          });

          if (!imgRes.ok) {
            throw new Error("Image Search Service returned status " + imgRes.status);
          }

          const imgData = await imgRes.json() as {
            status: string;
            query: string;
            images?: string[];
            sources?: string[];
          };

          const images = Array.isArray(imgData.images) ? imgData.images : [];

          if (imgData.status === "ok" && images.length > 0) {
            if (tempMsgId) {
              await sendTelegram(env, "editMessageText", {
                chat_id: chatId,
                message_id: tempMsgId,
                text: "📤 שולחת את התמונות לקבוצה..."
              });
            }
            await sendTelegram(env, "sendChatAction", {
              chat_id: chatId,
              action: "upload_photo"
            });

            let sentCount = 0;

            if (images.length === 1) {
              const photoRes = await sendTelegram(env, "sendPhoto", {
                chat_id: chatId,
                photo: images[0]
              });
              if (photoRes?.ok) sentCount = 1;
            } else {
              const mediaGroupRes = await sendTelegram(env, "sendMediaGroup", {
                chat_id: chatId,
                media: images.slice(0, 10).map(url => ({ type: "photo", media: url }))
              });
              if (mediaGroupRes?.ok) {
                sentCount = images.length;
              } else {
                // גיבוי אם אחת הכתובות חסומה להורדה ע"י טלגרם - שליחה פרטנית
                for (const url of images) {
                  const singleRes = await sendTelegram(env, "sendPhoto", {
                    chat_id: chatId,
                    photo: url
                  });
                  if (singleRes?.ok) sentCount++;
                }
              }
            }

            const sourcesText = (imgData.sources || []).join(", ");
            if (sentCount > 0) {
              imgToolResultStr = `נמצאו ונשלחו ישירות לקבוצה בטלגרם ${sentCount} תמונות עבור "${imgQuery}". מקורות: ${sourcesText}. אל תדפיסי שוב את הקישורים לתמונות, רק צייני בקצרה שהתמונות נשלחו.`;
            } else {
              imgToolResultStr = `נמצאו תמונות אך טלגרם לא הצליח לטעון אותן ישירות. קישורים: ${images.join("\n")}`;
            }
          } else {
            imgToolResultStr = `לא נמצאו תמונות מתאימות עבור "${imgQuery}". הציעי למשתמש לנסות מילות חיפוש אחרות.`;
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error("Image Search Service call failed:", errMsg);
          imgToolResultStr = "שגיאה בחיפוש התמונות: " + errMsg;
        }

        const toolCallId = toolCall.id || "call_" + Date.now();
        const argsString = typeof args === "string" ? args : JSON.stringify(args || {});

        const formattedToolCalls: any[] = [
          {
            id: toolCallId,
            type: "function",
            function: {
              name: "imageSearch",
              arguments: argsString
            },
            ...(toolCall.extra_content ? { extra_content: toolCall.extra_content } : {})
          }
        ];

        activeMessages.push({
          role: "assistant",
          content: aiResponse.response || "",
          tool_calls: formattedToolCalls
        });

        activeMessages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name: "imageSearch",
          content: imgToolResultStr
        });

        if (tempMsgId) {
          await sendTelegram(env, "editMessageText", {
            chat_id: chatId,
            message_id: tempMsgId,
            text: "✍️ מנסחת תשובה עבור הקבוצה..."
          });
        }

        console.log("9. Calling LLM Pipeline Turn 2 (Final Answer after imageSearch), continuing from provider: " + (aiResponse.provider || "gemini"));
        const finalAiResponse = await executeLLMPipeline(activeMessages, env, tools, aiResponse.provider || "gemini");
        finalAnswer = finalAiResponse.response || "התמונות נשלחו.";
      }
    } else {
      console.log("AI responded directly, no tool call needed.");
      finalAnswer = aiResponse.response || "לא הצלחתי לעבד את הפנייה.";
    }

    console.log("10. Final Answer calculated: " + finalAnswer);

    // שמירת התשובה המלאה לצורך היסטוריית השיחה
    messages.push({ role: "assistant", content: finalAnswer });

    if (messages.length > 11) {
      messages = trimHistorySafely(messages, 10);
    }

    await env.DATABASE.put(chatId, JSON.stringify(messages), { expirationTtl: 7200 });
    console.log("11. Conversation history updated in KV database.");

    // ---------------------------------------------------------------------
    // אינטגרציה מובנית ואסינכרונית עם וורקר ה-TTS דרך SERVICE BINDING
    // ---------------------------------------------------------------------
    const voiceDisabled = await env.DATABASE.get("voice_disabled:" + chatId);
    const ttsService = env.TTS_SERVICE;

    if (ttsService && voiceDisabled !== "true") {
      console.log("12. Triggering TTS Worker via Service Binding...");
      ctx.waitUntil((async () => {
        try {
          const cleanTextForTTS = stripMarkdownAndEmojis(finalAnswer);
          console.log("Clean text prepared for TTS:", cleanTextForTTS);

          const ttsRes = await ttsService.fetch("http://ttss.local/v1/audio/speech", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              input: cleanTextForTTS,
              voice: "he-IL-AvriNeural",
              speed: 1.5
            })
          });

          console.log("TTS Worker Service Binding response status: " + ttsRes.status);

          if (!ttsRes.ok) {
            const errText = await ttsRes.text();
            console.error("TTS Worker returned an error: " + errText);
            return;
          }

          const audioBuffer = await ttsRes.arrayBuffer();

          const formData = new FormData();
          formData.append("chat_id", chatId);
          formData.append(
            "voice",
            new Blob([audioBuffer], { type: "audio/mpeg" }),
            "voice.mp3"
          );

          const telegramRes = await fetch(
            "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendVoice",
            {
              method: "POST",
              body: formData,
              signal: AbortSignal.timeout(20000)
            }
          );

          const telegramData = await telegramRes.json() as { ok: boolean, description?: string };
          if (!telegramData.ok) {
            console.error("Failed to send voice message to Telegram: " + telegramData.description);
          } else {
            console.log("Voice message successfully sent to Telegram.");
          }
        } catch (ttsErr) {
          console.error("Failed to trigger TTS Worker or send voice to Telegram:", ttsErr);
        }
      })());
    } else {
      console.log("12. TTS Worker call skipped (either disabled by user or service binding missing).");
    }

    // 3. שידור מדורג של התשובה בטלגרם למניעת קפיצות
    if (tempMsgId) {
      console.log("13. Splitting answer and streaming chunks to Telegram...");
      const chunks = chunkText(finalAnswer);
      console.log("Answer divided into chunks: " + chunks.length);

      if (chunks.length > 0) {
        await sendTelegramWithMarkdownFallback(env, chatId, tempMsgId, chunks[0]);

        for (let i = 1; i < chunks.length; i++) {
          await sendTelegram(env, "sendChatAction", {
            chat_id: chatId,
            action: "typing"
          });

          await new Promise(resolve => setTimeout(resolve, 800));
          await sendNewTelegramWithMarkdownFallback(env, chatId, chunks[i]);
        }
      }
    }
    console.log("14. Conversation flow completed successfully.");

  } catch (err) { 
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error("CRITICAL AI / DATABASE Error: " + errMsg);

    if (tempMsgId && chatId) {
      try {
        await sendTelegram(env, "editMessageText", {
          chat_id: chatId,
          message_id: tempMsgId,
          text: "⚠️ אירעה שגיאה במהלך עיבוד השיחה: " + errMsg
        });
      } catch (teleErr) {
        console.error("Failed to notify user about error via Telegram:", teleErr);
      }
    }
  } 
}

// ============================================================================
// 🤖 מנגנון 3 מודלים מדורג (3-Tier LLM Fallback Pipeline) 
// ============================================================================

type LLMProvider = "gemini" | "nvidia" | "workers-ai";
const PROVIDER_ORDER: LLMProvider[] = ["gemini", "nvidia", "workers-ai"];

async function executeLLMPipeline( messages: any[], env: Env, tools?: any[], startProvider: LLMProvider = "gemini" ): Promise<any> { 
  const startIndex = PROVIDER_ORDER.indexOf(startProvider); 
  const providersToTry = startIndex >= 0 ? PROVIDER_ORDER.slice(startIndex) : PROVIDER_ORDER;

  let lastErr: any = null;

  for (const provider of providersToTry) { 
    try { 
      if (provider === "gemini") {
        return await callGeminiAPI(messages, env, tools); 
      }

      if (provider === "nvidia") {
        return await callNvidiaAPI(messages, env, tools);
      }

      // ספק אחרון בשרשרת - Cloudflare Workers AI (Llama 3.3 70B)
      const options: any = {
        messages: messages,
        max_tokens: 1024
      };
      if (tools) options.tools = tools;

      const cfRes = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", options);
      return {
        response: cfRes.response || "",
        tool_calls: cfRes.tool_calls,
        provider: "workers-ai" as LLMProvider
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`Model (${provider}) failed, trying next provider in chain (if any):`, msg);
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("All LLM providers in the pipeline failed."); 
}

// 🥇 מודל 1: פנייה ישירה ל-Google Gemini API
async function callGeminiAPI(messages: any[], env: Env, tools?: any[]): Promise<any> { 
  if (!env.GEMINI_API_KEY) { throw new Error("GEMINI_API_KEY is missing."); }

  const url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

  const formattedMessages = messages.map(m => { 
    const msg: any = { role: m.role, content: m.content }; 
    if (m.tool_calls) msg.tool_calls = m.tool_calls; 
    if (m.tool_call_id) msg.tool_call_id = m.tool_call_id; 
    if (m.name) msg.name = m.name; 
    return msg; 
  });

  const bodyPayload: any = { 
    model: "gemini-3.5-flash-lite", 
    messages: formattedMessages, 
    max_tokens: 1536 
  };

  if (tools) { bodyPayload.tools = tools; }

  console.log("Calling Direct Google Gemini API...");

  const response = await fetch(url, { 
    method: "POST", 
    headers: { 
      "Content-Type": "application/json", 
      "Authorization": "Bearer " + env.GEMINI_API_KEY 
    }, 
    body: JSON.stringify(bodyPayload), 
    signal: AbortSignal.timeout(15000) 
  });

  if (!response.ok) { 
    const errText = await response.text(); 
    throw new Error("Google Gemini API error: " + errText); 
  }

  const resJson = await response.json() as any; 
  const choice = resJson?.choices?.[0];

  return { 
    response: choice?.message?.content || "", 
    tool_calls: choice?.message?.tool_calls, 
    provider: "gemini" as LLMProvider 
  }; 
}

// 🥈 מודל 2: פנייה ישירה ל-NVIDIA NIM API
async function callNvidiaAPI(messages: any[], env: Env, tools?: any[]): Promise<any> { 
  if (!env.NVIDIA_API_KEY) { throw new Error("NVIDIA_API_KEY is missing."); }

  const nvidiaUrl = "https://integrate.api.nvidia.com/v1/chat/completions";

  const formattedMessages = messages.map(m => { 
    const msg: any = { role: m.role, content: m.content }; 
    if (m.tool_calls) msg.tool_calls = m.tool_calls; 
    if (m.tool_call_id) msg.tool_call_id = m.tool_call_id; 
    if (m.name) msg.name = m.name; 
    return msg; 
  });

  const bodyPayload: any = { 
    model: "nvidia/nemotron-3-super-120b-a12b", 
    messages: formattedMessages, 
    temperature: 1, 
    top_p: 0.95, 
    max_tokens: 1536 
  };

  if (tools) { bodyPayload.tools = tools; }

  console.log("Sending direct payload to NVIDIA NIM API...");

  const response = await fetch(nvidiaUrl, { 
    method: "POST", 
    headers: { 
      "Content-Type": "application/json", 
      "Authorization": "Bearer " + env.NVIDIA_API_KEY 
    }, 
    body: JSON.stringify(bodyPayload), 
    signal: AbortSignal.timeout(20000) 
  });

  if (!response.ok) { 
    const errText = await response.text(); 
    throw new Error("NVIDIA API error: " + errText); 
  }

  const resJson = await response.json() as any; 
  const choice = resJson?.choices?.[0];

  return { 
    response: choice?.message?.content || "", 
    tool_calls: choice?.message?.tool_calls, 
    provider: "nvidia" as LLMProvider 
  }; 
}

// ============================================================================
// 🛠️ פונקציות עזר 
// ============================================================================

function stripMarkdownAndEmojis(text: string): string { 
  return text
    .replace(/[*_`#~\[\]()]/g, "") 
    .replace(/[\u{1F300}-\u{1F9FF}]/gu, "") 
    .replace(/[\u{2700}-\u{27BF}]/gu, "") 
    .replace(/[\u{2600}-\u{26FF}]/gu, "") 
    .replace(/[\r\n]+/g, " ") 
    .trim(); 
}

function trimHistorySafely(messages: any[], maxNonSystem: number = 10): any[] {
  if (messages.length === 0) return messages;

  const hasSystem = messages[0]?.role === "system"; 
  const systemMsg = hasSystem ? messages[0] : null; 
  const rest = hasSystem ? messages.slice(1) : messages;

  let trimmed = rest.slice(-maxNonSystem);

  while (trimmed.length > 0 && trimmed[0]?.role === "tool") { trimmed = trimmed.slice(1); }

  while ( 
    trimmed.length > 0 && 
    trimmed[0]?.role === "assistant" && 
    Array.isArray(trimmed[0]?.tool_calls) && 
    trimmed[0].tool_calls.length > 0 && 
    trimmed[1]?.role !== "tool" 
  ) { trimmed = trimmed.slice(1); }

  return systemMsg ? [systemMsg, ...trimmed] : trimmed; 
}

function chunkText(text: string): string[] { 
  const paragraphs = text.split(/\n\n+/).filter(p => p.trim().length > 0); 
  const chunks: string[] = []; 
  let currentChunk = "";

  for (const para of paragraphs) { 
    if (currentChunk.length + para.length + 2 > 600) { 
      if (currentChunk) { chunks.push(currentChunk.trim()); currentChunk = ""; } 
      if (para.length > 600) { 
        let temp = para; 
        while (temp.length > 600) { chunks.push(temp.substring(0, 600)); temp = temp.substring(600); } 
        currentChunk = temp; 
      } else { currentChunk = para; } 
    } else { currentChunk = currentChunk ? currentChunk + "\n\n" + para : para; } 
  } 
  if (currentChunk) { chunks.push(currentChunk.trim()); } 
  return chunks; 
}

async function sendTelegram(env: Env, method: string, payload: any): Promise<any> {
  const url = "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method; 
  const response = await fetch(url, { 
    method: "POST", 
    headers: { "Content-Type": "application/json" }, 
    body: JSON.stringify(payload), 
    signal: AbortSignal.timeout(15000) 
  }); 
  return response.json(); 
}

async function sendTelegramWithMarkdownFallback( env: Env, chatId: string, messageId: number, text: string ): Promise<void> { 
  const payloadMarkdown = { chat_id: chatId, message_id: messageId, text: text, parse_mode: "Markdown" };
  const res = await sendTelegram(env, "editMessageText", payloadMarkdown); 
  if (!res.ok) { await sendTelegram(env, "editMessageText", { chat_id: chatId, message_id: messageId, text: text }); } 
}

async function sendNewTelegramWithMarkdownFallback( env: Env, chatId: string, text: string ): Promise<any> { 
  const payloadMarkdown = { chat_id: chatId, text: text, parse_mode: "Markdown" };
  let res = await sendTelegram(env, "sendMessage", payloadMarkdown); 
  if (!res.ok) { res = await sendTelegram(env, "sendMessage", { chat_id: chatId, text: text }); } 
  return res; 
}
