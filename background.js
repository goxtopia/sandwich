// Register context menu on installation
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'sandwich-annotate-selection',
    title: '三明治翻译此词/句: "%s"',
    contexts: ['selection']
  });
});

// Listen for messages from popup and content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'test_connection') {
    testConnection(message.config)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // Keep message channel open for async response
  }

  if (message.type === 'analyze_text') {
    analyzeText(message.text, message.config)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // Keep message channel open for async response
  }
});

// Listen for context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'sandwich-annotate-selection' && tab) {
    const selectionText = info.selectionText.trim();
    if (!selectionText) return;

    // Inform content script to show a loading bubble and retrieve selection context
    chrome.tabs.sendMessage(tab.id, {
      action: 'show_selection_loading',
      text: selectionText
    }, async (response) => {
      // Suppress error if content script isn't listening yet
      const err = chrome.runtime.lastError;

      const context = (response && response.context) ? response.context : selectionText;
      const word = (response && response.word) ? response.word : selectionText;

      try {
        // Get active config from storage
        const config = await new Promise(resolve => {
          chrome.storage.local.get({
            apiUrl: 'http://localhost:8080/v1',
            apiKey: '',
            apiModel: 'qwen2.5',
            apiTemp: 0.2,
            userLevel: 'cet4',
            explainLang: 'zh'
          }, resolve);
        });

        // Request LLM translation for selection with context
        const result = await translateSelection(word, context, config);

        if (result && result.success) {
          // Send translation back to tab
          chrome.tabs.sendMessage(tab.id, {
            action: 'apply_selection_annotation',
            word: word,
            explanation: result.explanation,
            contextualExplanation: result.contextualExplanation,
            explainLang: config.explainLang
          });
        } else {
          throw new Error(result ? result.error : '翻译失败');
        }
      } catch (err) {
        console.error('Selection translation error:', err);
        chrome.tabs.sendMessage(tab.id, {
          action: 'apply_selection_error',
          text: word,
          error: err.message
        });
      }
    });
  }
});

// Test Connection Helper
async function testConnection(config) {
  const { apiUrl, apiKey, apiModel, apiTemp } = config;
  const cleanUrl = apiUrl.replace(/\/+$/, ''); // Strip trailing slashes
  const targetUrl = `${cleanUrl}/chat/completions`;
  
  const headers = {
    'Content-Type': 'application/json'
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const startTime = Date.now();
  
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout for test

  try {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({
        model: apiModel,
        messages: [{ role: 'user', content: 'Say hello and nothing else.' }],
        max_tokens: 10,
        temperature: apiTemp
      }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorText = await response.text();
      return { 
        success: false, 
        error: `HTTP Error ${response.status}: ${errorText || response.statusText}` 
      };
    }

    const data = await response.json();
    const latency = Date.now() - startTime;
    
    if (data.choices && data.choices[0]) {
      return { success: true, latency };
    } else {
      return { success: false, error: '接口未返回预期的 choice 数据结构' };
    }
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      return { success: false, error: '请求超时，请检查服务是否已启动并在该端口监听' };
    }
    return { success: false, error: err.message };
  }
}

// Analyze Text Helper
async function analyzeText(text, config) {
  const { apiUrl, apiKey, apiModel, apiTemp, userLevel, explainLang } = config;
  const cleanUrl = apiUrl.replace(/\/+$/, '');
  const targetUrl = `${cleanUrl}/chat/completions`;

  const headers = {
    'Content-Type': 'application/json'
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  // Map user level to a descriptive prompt instruction
  const levelDescriptions = {
    beginner: 'a Beginner (vocabulary size ~3,000 words, basic daily words). Identify and translate words that are intermediate or advanced.',
    cet4: 'a CET-4 student (vocabulary size ~4,500 words). Identify and translate words that are above College English Test Level 4 (e.g. CET-6, TOEFL, GRE words).',
    cet6: 'a CET-6 student (vocabulary size ~6,000 words). Identify and translate words that are above College English Test Level 6 (e.g. TOEFL, GRE words).',
    toefl: 'a TOEFL/IELTS student (vocabulary size ~8,000 words). Identify and translate words that are advanced academic vocabulary, rare verbs, or idioms.',
    gre: 'a GRE/Advanced student (vocabulary size ~12,000 words). Only identify extremely rare, archaic, or highly specialized jargon.'
  };

  const selectedLevelDesc = levelDescriptions[userLevel] || levelDescriptions['cet4'];
  const languageInstruction = explainLang === 'zh' 
    ? 'Provide a concise Chinese translation/explanation.' 
    : 'Provide a very simple English definition/explanation.';

  const systemPrompt = `You are a helpful reading assistant. Your task is to read the provided text and identify English words or phrases that are unfamiliar/difficult for someone at the user's level.
User's English Level: ${selectedLevelDesc}
Explanation Style: ${languageInstruction}

### Constraints:
1. Identify ONLY words/phrases that ACTUALLY appear in the input text.
2. For each identified word/phrase, provide the explanation.
3. Return ONLY a valid JSON array of objects. Do not write markdown wrappers like \`\`\`json or conversational preamble.
4. If no words need explanation, return an empty array: []
5. Return a flat array matching this JSON structure:
[
  {"word": "string (the exact word or phrase from the text)", "explanation": "string (its explanation)"}
]

### Example of expected output structure (hypothetical, do not copy):
[
  {"word": "stubborn", "explanation": "${explainLang === 'zh' ? '固执的' : "refusing to change one's attitude or opinion"}"}
]`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000); // 45s timeout for analysis

  try {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({
        model: apiModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Analyze this text:\n\n${text}` }
        ],
        temperature: apiTemp,
        response_format: { type: 'json_object' } // Request JSON mode if supported by backend
      }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`API Error ${response.status}: ${errorText || response.statusText}`);
    }

    const data = await response.json();
    const resultText = data.choices && data.choices[0] && data.choices[0].message.content;
    
    if (!resultText) {
      throw new Error('API returned an empty response.');
    }

    const cleanedJson = sanitizeJsonString(resultText);
    const parsedData = JSON.parse(cleanedJson);

    // Validate structure: must be an array or an object with an array
    if (Array.isArray(parsedData)) {
      return { success: true, words: parsedData };
    } else if (parsedData && typeof parsedData === 'object') {
      // Sometimes models return {"words": [...]} or similar nested arrays
      for (const key in parsedData) {
        if (Array.isArray(parsedData[key])) {
          return { success: true, words: parsedData[key] };
        }
      }
      return { success: true, words: [] };
    } else {
      throw new Error('返回的 JSON 不是预期的数组格式');
    }

  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      throw new Error('请求超时。大语言模型响应时间过长。');
    }
    throw err;
  }
}

// Clean and sanitize model response to ensure it parses as JSON
function sanitizeJsonString(str) {
  let cleaned = str.trim();
  
  // Remove thought or thinking blocks (e.g., <thought>...</thought> or <think>...</think>)
  cleaned = cleaned.replace(/^<(thought|think)>[\s\S]*?<\/\1>/gi, '');
  cleaned = cleaned.trim();
  
  // Remove markdown code block wrappers if present (e.g. ```json ... ``` or ``` ...)
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```[a-zA-Z]*\s*/, '');
    cleaned = cleaned.replace(/\s*```$/, '');
  }

  cleaned = cleaned.trim();
  return cleaned;
}

// Request translation/explanation for selected text with context
async function translateSelection(word, context, config) {
  const { apiUrl, apiKey, apiModel, apiTemp, explainLang } = config;
  const cleanUrl = apiUrl.replace(/\/+$/, '');
  const targetUrl = `${cleanUrl}/chat/completions`;

  const headers = {
    'Content-Type': 'application/json'
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const languageInstruction = explainLang === 'zh' 
    ? 'Provide a concise Chinese translation/explanation.' 
    : 'Provide a very simple English definition/explanation.';

  const systemPrompt = `You are a helpful reading assistant. The user selected a word or phrase from a text because they don't know it.
You will be given the target word/phrase and the sentence context in which it appears (the target word/phrase is emphasized with **markers** in the context).

Your task is to provide two explanations:
1. A general, context-independent explanation/translation of the word (representing its primary or dictionary meaning, independent of the sentence).
2. A contextual explanation/translation of the word that is most appropriate for the provided sentence context.

Explanation Style: ${languageInstruction}

### Constraints:
1. Provide concise translations/explanations.
2. Return ONLY a valid JSON object. Do not write markdown wrappers like \`\`\`json or conversational preamble.
3. Return structured JSON matching this schema:
{
  "word": "string (the exact target word or phrase)",
  "explanation": "string (the general/primary explanation of the word, independent of the sentence)",
  "contextualExplanation": "string (the explanation/translation that fits best in this specific sentence context)"
}

### Example of expected output structure (hypothetical, do not copy):
{
  "word": "bank",
  "explanation": "${explainLang === 'zh' ? '银行；岸，堤' : 'an institution for receiving, keeping, and lending money; or the land alongside a body of water'}",
  "contextualExplanation": "${explainLang === 'zh' ? '岸，堤' : 'the land alongside a body of water'}"
}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000); // 15s timeout

  try {
    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({
        model: apiModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Target Word: "${word}"\nContext Sentence: "${context}"` }
        ],
        temperature: apiTemp,
        response_format: { type: 'json_object' }
      }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`API Error ${response.status}: ${errorText || response.statusText}`);
    }

    const data = await response.json();
    const resultText = data.choices && data.choices[0] && data.choices[0].message.content;
    
    if (!resultText) {
      throw new Error('API returned an empty response.');
    }

    const cleanedJson = sanitizeJsonString(resultText);
    const parsedData = JSON.parse(cleanedJson);

    if (parsedData && parsedData.explanation && parsedData.contextualExplanation) {
      return { 
        success: true, 
        explanation: parsedData.explanation,
        contextualExplanation: parsedData.contextualExplanation
      };
    } else if (parsedData && parsedData.explanation) {
      return { 
        success: true, 
        explanation: parsedData.explanation,
        contextualExplanation: parsedData.explanation 
      };
    } else {
      throw new Error('JSON structure missing "explanation" or "contextualExplanation" field.');
    }

  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      throw new Error('请求超时。大语言模型响应时间过长。');
    }
    throw err;
  }
}

