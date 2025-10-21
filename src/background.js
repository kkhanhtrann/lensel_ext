// Fires once when Chrome installs or reloads the extension.
const loadSystemPrompt = (() => {
  let cached;
  return async () => {
    if (cached !== undefined) {
      return cached;
    }
    const url = chrome.runtime.getURL("config/systemPrompt.txt");
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to load system prompt (${response.status})`);
    }
    const prompt = (await response.text()).trim();
    cached = prompt;
    return prompt;
  };
})();

chrome.runtime.onInstalled.addListener(() => {
  console.log("Lensel extension installed");
});

// Central message bus for the extension. Every context (content/popup) talks to the
// background worker, which then reaches out to OpenAI or shared storage on their behalf.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "lensel/open-overlay") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs?.length) {
        chrome.tabs.sendMessage(tabs[0].id, { type: "lensel/show-overlay" }, () => {
          if (chrome.runtime.lastError) {
            console.warn("[Lensel] Could not reach content script for overlay", chrome.runtime.lastError.message);
          }
        });
      }
    });
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "lensel/trigger-highlight") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs?.length) {
        chrome.tabs.sendMessage(tabs[0].id, { type: "lensel/activate-highlight" }, () => {
          if (chrome.runtime.lastError) {
            console.warn("[Lensel] Could not reach content script for highlight", chrome.runtime.lastError.message);
          }
        });
      }
    });
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "lensel/ask") {
    // A page just asked a question from the overlay.
    const { question, history = [], includeContext, pageContext } = message.payload ?? {};
    if (!question) {
      sendResponse({ ok: false, error: "Missing question" });
      return false;
    }

    Promise.all([loadSystemPrompt(), chrome.storage.local.get("lenselConfig")]).then(([systemPrompt, { lenselConfig }]) => {
      // Pull secrets from the popup's saved settings.
      const apiKey = lenselConfig?.apiKey;
      const model = lenselConfig?.model ?? "gpt-5";

      if (!apiKey) {
        sendResponse({ ok: false, error: "Add an API key in the Lensel popup before asking questions." });
        return;
      }

      const messages = [
        {
          role: "system",
          content: systemPrompt
        },
        {
          role: "system",
          content: "When you present formulas, wrap them in $...$ (inline) or $$...$$ (block). Do not rely on Unicode subscripts or plain text — use LaTeX commands."
        }
      ];

      if (includeContext && pageContext) {
        messages.push({
          role: "system",
          content: `Page context:\n${pageContext}`
        });
      }

      // Rehydrate the chat history from the content script. We only honour user/assistant roles.
      history.forEach((entry) => {
        if (!entry?.role || !entry?.content) {
          return;
        }
        const role = entry.role === "assistant" ? "assistant" : "user";
        messages.push({ role, content: entry.content });
      });

      const controller = new AbortController();

      // Delegate to OpenAI with streaming enabled for better UX

      fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages,
          stream: true
        }),
        signal: controller.signal
      })
        .then(async (response) => {
          if (!response.ok) {
            let messageText = "OpenAI request failed.";
            try {
              const body = await response.json();
              if (body?.error?.message) {
                messageText = body.error.message;
              }
            } catch (error) {
              // Keep default message.
            }
            sendResponse({ ok: false, error: messageText, status: response.status });
            return;
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let fullAnswer = "";

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed === "data: [DONE]") continue;
                if (!trimmed.startsWith("data: ")) continue;

                try {
                  const jsonStr = trimmed.slice(6);
                  const parsed = JSON.parse(jsonStr);
                  const delta = parsed?.choices?.[0]?.delta?.content;
                  
                  if (delta) {
                    fullAnswer += delta;
                    // Send incremental update to content script
                    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                      if (tabs?.length) {
                        chrome.tabs.sendMessage(tabs[0].id, {
                          type: "lensel/stream-chunk",
                          chunk: delta,
                          fullText: fullAnswer
                        });
                      }
                    });
                  }
                } catch (parseError) {
                  console.warn("[Lensel] Failed to parse SSE chunk", parseError);
                }
              }
            }

            // Send final response
            sendResponse({ ok: true, answer: fullAnswer.trim() });
          } catch (streamError) {
            console.error("[Lensel] Stream processing error", streamError);
            sendResponse({
              ok: false,
              error: streamError?.message ?? "Stream processing error."
            });
          }
        })
        .catch((error) => {
          const aborted = error.name === "AbortError";
          console.error("[Lensel] OpenAI request failed", error);
          sendResponse({
            ok: false,
            error: aborted ? "Lensel timed out waiting for OpenAI." : (error?.message ?? "Network error.")
          });
        });
    }).catch((error) => {
      sendResponse({ ok: false, error: error?.message ?? "Lensel failed to load configuration." });
    });

    return true;
  }

  if (message?.type === "lensel/validate-api-key") {
    // Popup wants to check whether the provided key is legit before saving it.
    const { apiKey } = message.payload ?? {};
    if (!apiKey) {
      sendResponse({ ok: false, error: "Missing API key" });
      return false;
    }

    // Ping OpenAI's Models endpoint to confirm the API key works before saving it.
    const controller = new AbortController();

    fetch("https://api.openai.com/v1/models", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`
      },
      signal: controller.signal
    })
      .then(async (response) => {
        if (response.ok) {
          sendResponse({ ok: true });
          return;
        }

        const isAuthFailure = response.status === 401 || response.status === 403;
        let errorMessage = isAuthFailure ? "Invalid API key." : "API validation failed.";
        try {
          const body = await response.json();
          if (body?.error?.message) {
            errorMessage = body.error.message;
          }
        } catch (error) {
          // Ignore JSON parse errors; keep fallback message.
        }

        sendResponse({
          ok: false,
          error: errorMessage,
          status: response.status
        });
      })
      .catch((error) => {
        const aborted = error.name === "AbortError";
        sendResponse({
          ok: false,
          error: aborted ? "Validation timed out." : (error?.message ?? "Network error during validation.")
        });
      });

    return true;
  }

  return false;
});
