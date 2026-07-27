// Core state variables
let isRunning = false;
let shouldStop = false;
let processedBlocksCount = 0;
let totalBlocksCount = 0;
let activeConfig = null;
let currentProgressPercent = 0;
let currentStatusText = '';

// DOM references
let globalProgressBar = null;
let floatingWidget = null;

// Registry of modified elements for reverting
const modifiedElements = []; // Store elements that were modified in inline mode
const wrappedContainers = []; // Store wrapper divs created in block replacement mode

// Initialize messaging listener
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'start_reading') {
    if (isRunning) {
      sendResponse({ success: false, error: '已经有任务在运行中' });
      return;
    }
    startProcessing()
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'reset_page') {
    revertPage();
    sendResponse({ success: true });
    return;
  }

  if (request.action === 'get_progress') {
    sendResponse({
      running: isRunning,
      percentage: currentProgressPercent,
      statusText: currentStatusText
    });
    return;
  }

  if (request.action === 'show_selection_loading') {
    const contextInfo = showSelectionLoading();
    sendResponse({ success: true, ...contextInfo });
    return;
  }

  if (request.action === 'apply_selection_annotation') {
    applySelectionAnnotation(request.word, request.explanation, request.contextualExplanation, request.explainLang);
    sendResponse({ success: true });
    return;
  }

  if (request.action === 'apply_selection_error') {
    applySelectionError(request.error);
    sendResponse({ success: true });
    return;
  }
});

// Helper: Escape Regex Special Characters
function escapeRegex(string) {
  return string.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
}

// Helper: Calculate text offset of a Node relative to a parent element's textContent
function getTextOffsetOfNode(root, targetNode, targetOffset) {
  let offset = 0;
  let found = false;

  function walk(node) {
    if (found) return;
    if (node === targetNode) {
      offset += targetOffset;
      found = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      offset += node.nodeValue.length;
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      for (const child of node.childNodes) {
        walk(child);
        if (found) return;
      }
    }
  }

  walk(root);
  return found ? offset : -1;
}

// Helper: Retrieve the surrounding sentence context for selection
function getSelectionContext(selection, range) {
  try {
    const selectedText = range.toString().trim();
    if (!selectedText) return { word: '', context: '' };

    // Find the parent block element
    let parent = range.commonAncestorContainer;
    if (parent.nodeType !== Node.ELEMENT_NODE) {
      parent = parent.parentNode;
    }
    const blockElement = parent.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, td, div') || parent;
    const blockText = blockElement.textContent || '';

    // Calculate start and end offsets relative to blockElement's textContent
    const startIndex = getTextOffsetOfNode(blockElement, range.startContainer, range.startOffset);
    const endIndex = getTextOffsetOfNode(blockElement, range.endContainer, range.endOffset);

    if (startIndex !== -1 && endIndex !== -1) {
      // Reconstruct text with target markers
      const textBefore = blockText.substring(0, startIndex);
      const selText = blockText.substring(startIndex, endIndex);
      const textAfter = blockText.substring(endIndex);

      const markedText = textBefore + '__TARGET_START__' + selText + '__TARGET_END__' + textAfter;

      const markerStartIdx = markedText.indexOf('__TARGET_START__');
      const markerEndIdx = markedText.indexOf('__TARGET_END__');

      // Find sentence start (look backward for '.', '?', '!', '\n')
      let sentenceStart = 0;
      for (let i = markerStartIdx - 1; i >= 0; i--) {
        if (['.', '?', '!', '\n'].includes(markedText[i])) {
          sentenceStart = i + 1;
          break;
        }
      }

      // Find sentence end (look forward for '.', '?', '!', '\n')
      let sentenceEnd = markedText.length;
      for (let i = markerEndIdx; i < markedText.length; i++) {
        if (['.', '?', '!', '\n'].includes(markedText[i])) {
          sentenceEnd = i + 1;
          break;
        }
      }

      let sentence = markedText.substring(sentenceStart, sentenceEnd).trim();

      // Replace markers with Markdown emphasis (**word**)
      sentence = sentence.replace('__TARGET_START__', '**').replace('__TARGET_END__', '**');
      
      // Normalize whitespace
      sentence = sentence.replace(/\s+/g, ' ');

      return {
        word: selectedText,
        context: sentence
      };
    }

    return {
      word: selectedText,
      context: selectedText
    };
  } catch (err) {
    console.error('Error getting selection context:', err);
    try {
      const selectedText = range.toString().trim();
      return { word: selectedText, context: selectedText };
    } catch (_) {
      return { word: '', context: '' };
    }
  }
}

// Find Candidate Elements in the DOM
function getCandidateElements(root = document.body) {
  const candidates = [];
  const ignoredTags = new Set([
    'SCRIPT', 'STYLE', 'LINK', 'SVG', 'CODE', 'PRE', 'NOSCRIPT', 
    'IFRAME', 'NAV', 'FOOTER', 'HEADER', 'BUTTON', 'INPUT', 
    'TEXTAREA', 'SELECT', 'CANVAS', 'AUDIO', 'VIDEO', 'DIALOG', 'FORM'
  ]);
  
  function walk(node) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const tagName = node.tagName.toUpperCase();
      if (ignoredTags.has(tagName) || node.getAttribute('role') === 'button' || node.classList.contains('sandwich-floating-widget')) {
        return;
      }
      
      // Target standard readable text container elements
      const textContainers = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TD']);
      if (textContainers.has(tagName)) {
        const text = node.innerText.trim();
        // Check if there are at least some English-looking words
        if (text && /[a-zA-Z]{2,}/.test(text)) {
          candidates.push(node);
          return; // Skip walking children of these elements to avoid duplicate matches
        }
      }
      
      // For general elements (like DIV, SPAN), check if they contain direct English text nodes
      let hasBlockChildren = false;
      let hasDirectEnglishText = false;
      let directTextLength = 0;
      
      for (const child of node.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const childTag = child.tagName.toUpperCase();
          if (textContainers.has(childTag) || childTag === 'DIV') {
            hasBlockChildren = true;
          }
        } else if (child.nodeType === Node.TEXT_NODE) {
          const val = child.nodeValue.trim();
          if (val && /[a-zA-Z]{2,}/.test(val)) {
            hasDirectEnglishText = true;
            directTextLength += val.length;
          }
        }
      }
      
      if (hasDirectEnglishText && !hasBlockChildren && directTextLength > 15) {
        candidates.push(node);
        return;
      }
      
      for (const child of node.childNodes) {
        walk(child);
      }
    }
  }
  
  walk(root);
  
  // Filter for visibility
  return candidates.filter(el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && el.offsetHeight > 0;
  });
}

// Group Candidate Elements to optimize LLM requests
function groupCandidates(candidates, maxChars = 800) {
  const groups = [];
  let currentGroup = [];
  let currentLength = 0;
  
  for (const el of candidates) {
    // Skip elements that are inside already-collected block wrappers (e.g. from previous runs)
    if (el.closest('.sandwich-block-wrapper')) continue;

    const text = el.innerText.trim();
    if (!text) continue;
    
    if (currentLength + text.length > maxChars && currentGroup.length > 0) {
      groups.push({
        elements: currentGroup,
        text: currentGroup.map(e => e.innerText.trim()).join('\n\n')
      });
      currentGroup = [];
      currentLength = 0;
    }
    
    currentGroup.push(el);
    currentLength += text.length;
  }
  
  if (currentGroup.length > 0) {
    groups.push({
      elements: currentGroup,
      text: currentGroup.map(e => e.innerText.trim()).join('\n\n')
    });
  }
  
  return groups;
}

// Revert all DOM modifications
function revertPage() {
  shouldStop = true;
  isRunning = false;

  // Restore Inline Mode Modifications
  for (const el of modifiedElements) {
    if (el && el.__sandwich_original_html !== undefined) {
      el.innerHTML = el.__sandwich_original_html;
      delete el.__sandwich_original_html;
    }
  }
  modifiedElements.length = 0;

  // Restore Block Replacement Modifications
  for (const item of wrappedContainers) {
    const { container, originalEl } = item;
    if (container && originalEl && container.parentNode) {
      // Put original element back in its place
      container.parentNode.insertBefore(originalEl, container);
      // Remove container
      container.parentNode.removeChild(container);
      // Clean up styles and classes
      originalEl.style.display = '';
      originalEl.classList.remove('sandwich-block-original');
    }
  }
  wrappedContainers.length = 0;

  // Remove UI widgets
  if (globalProgressBar && globalProgressBar.parentNode) {
    globalProgressBar.parentNode.removeChild(globalProgressBar);
    globalProgressBar = null;
  }
  if (floatingWidget && floatingWidget.parentNode) {
    floatingWidget.parentNode.removeChild(floatingWidget);
    floatingWidget = null;
  }

  currentProgressPercent = 0;
  currentStatusText = '';
  notifyPopup();
}

// Start analysis and rendering pipeline
async function startProcessing() {
  isRunning = true;
  shouldStop = false;
  processedBlocksCount = 0;
  
  // Load configuration
  activeConfig = await new Promise(resolve => {
    chrome.storage.local.get({
      apiUrl: 'http://localhost:8080/v1',
      apiKey: '',
      apiModel: 'qwen2.5',
      apiTemp: 0.2,
      userLevel: 'cet4',
      explainLang: 'zh',
      renderMode: 'inline'
    }, resolve);
  });

  // Reset page in case of previous run
  revertPage();
  isRunning = true; // Set back to true since revertPage sets it to false
  shouldStop = false;

  // Create UI Controls
  createUI();

  updateProgress(0, '正在扫描网页可读文本...');

  // Identify reading targets
  const candidates = getCandidateElements();
  if (candidates.length === 0) {
    updateProgress(100, '网页未检测到可读的英文文本');
    setTimeout(revertPage, 4000);
    return;
  }

  const groups = groupCandidates(candidates, 750); // Aggregated elements of ~750 characters
  totalBlocksCount = groups.length;
  updateProgress(0, `已将网页划分为 ${totalBlocksCount} 个文本块，开始分析...`);

  // Process blocks sequentially
  for (let i = 0; i < totalBlocksCount; i++) {
    if (shouldStop) break;

    const group = groups[i];
    updateProgress((i / totalBlocksCount) * 100, `正在分析第 ${i + 1}/${totalBlocksCount} 个文本块...`);

    try {
      const response = await sendToBackground(group.text);
      if (shouldStop) break;

      if (response && response.success && response.words && response.words.length > 0) {
        applyAnnotationsToGroup(group.elements, response.words, activeConfig.renderMode);
      }
    } catch (err) {
      console.error('Sandwich Reading processing block error:', err);
      // We continue processing subsequent blocks despite occasional block errors
    }

    processedBlocksCount = i + 1;
  }

  if (!shouldStop) {
    updateProgress(100, '🎉 三明治英文标注处理完毕！');
    if (floatingWidget) {
      // Hide Stop button, keep Revert button
      const stopBtn = floatingWidget.querySelector('.sandwich-widget-btn-primary');
      if (stopBtn) stopBtn.style.display = 'none';
      const textNode = floatingWidget.querySelector('.sandwich-widget-text');
      if (textNode) textNode.textContent = `标注完成！共处理了 ${totalBlocksCount} 个文本块。`;
    }
  }
}

// Send Text Block to background service worker for API call
function sendToBackground(text) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({
      type: 'analyze_text',
      text: text,
      config: activeConfig
    }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response);
      }
    });
  });
}

// Apply API response word list annotations to elements in group
function applyAnnotationsToGroup(elements, wordList, renderMode) {
  // Sort wordList by word length descending to prevent substring clash
  const sortedWords = [...wordList].sort((a, b) => b.word.length - a.word.length);

  for (const el of elements) {
    if (renderMode === 'replace') {
      applyBlockReplacement(el, sortedWords);
    } else {
      applyInlineAnnotation(el, sortedWords);
    }
  }
}

// Inline Mode: Edit text nodes directly
function applyInlineAnnotation(el, wordList) {
  // Save original html if not saved yet
  if (el.__sandwich_original_html === undefined) {
    el.__sandwich_original_html = el.innerHTML;
    modifiedElements.push(el);
  }

  processTextNodes(el, wordList);
}

// Block Replacement Mode: Swap original block with cloned/annotated block
function applyBlockReplacement(el, wordList) {
  const parent = el.parentNode;
  if (!parent) return;

  // Create wrapper container
  const container = document.createElement('div');
  container.className = 'sandwich-block-wrapper';

  // Clone original element
  const originalEl = el;
  const annotatedEl = originalEl.cloneNode(true);

  // Apply annotations inside clone
  processTextNodes(annotatedEl, wordList);

  // Classify elements
  originalEl.classList.add('sandwich-block-original');
  originalEl.style.display = 'none';

  annotatedEl.classList.add('sandwich-block-annotated');

  // Create interactive toggle badge
  const toggleBadge = document.createElement('div');
  toggleBadge.className = 'sandwich-block-toggle-badge';
  toggleBadge.textContent = '🥪 Translated';
  
  // Set up event toggles
  toggleBadge.addEventListener('click', (e) => {
    e.stopPropagation();
    const isShowingOriginal = originalEl.style.display !== 'none';
    if (isShowingOriginal) {
      originalEl.style.display = 'none';
      annotatedEl.style.display = '';
      toggleBadge.textContent = '🥪 Translated';
      toggleBadge.style.background = 'linear-gradient(135deg, #6366f1 0%, #a855f7 100%)';
    } else {
      originalEl.style.display = '';
      annotatedEl.style.display = 'none';
      toggleBadge.textContent = '📄 Original';
      toggleBadge.style.background = '#475569';
    }
  });

  // Inject wrapper before original element, then insert children
  parent.insertBefore(container, originalEl);
  container.appendChild(originalEl); // original element goes in
  container.appendChild(annotatedEl); // cloned element goes in
  container.appendChild(toggleBadge);

  wrappedContainers.push({
    container,
    originalEl,
    annotatedEl
  });
}

// Walk through an element's child nodes recursively and annotate text nodes
function processTextNodes(el, wordList) {
  const childNodes = Array.from(el.childNodes);
  for (const child of childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      // Avoid processing our own annotations
      if (child.classList.contains('sandwich-word-highlight') || 
          child.classList.contains('sandwich-word-explanation') ||
          child.classList.contains('sandwich-block-wrapper')) {
        continue;
      }
      processTextNodes(child, wordList);
    } else if (child.nodeType === Node.TEXT_NODE) {
      replaceTextInNode(child, wordList);
    }
  }
}

// Regex find & replace on single text node
function replaceTextInNode(node, wordList) {
  if (node.nodeType !== Node.TEXT_NODE) return;
  
  const text = node.nodeValue;
  if (!text.trim()) return;

  for (const item of wordList) {
    const word = item.word;
    const explanation = item.explanation;
    
    // Strict word boundary check (case-insensitive)
    const escapedWord = escapeRegex(word);
    const regex = new RegExp(`\\b(${escapedWord})\\b`, 'i');
    const match = text.match(regex);
    
    if (match) {
      const matchedText = match[0];
      const matchIndex = match.index;
      
      const beforeText = text.substring(0, matchIndex);
      const afterText = text.substring(matchIndex + matchedText.length);
      
      const wrapperSpan = document.createElement('span');
      wrapperSpan.className = 'sandwich-word-highlight';
      wrapperSpan.textContent = matchedText;
      
      const explanationSpan = document.createElement('span');
      explanationSpan.className = 'sandwich-word-explanation';
      explanationSpan.textContent = `(${explanation})`;
      
      wrapperSpan.appendChild(explanationSpan);
      
      const parent = node.parentNode;
      if (!parent) return;
      
      if (beforeText) {
        const beforeNode = document.createTextNode(beforeText);
        parent.insertBefore(beforeNode, node);
      }
      
      parent.insertBefore(wrapperSpan, node);
      
      // Update original text node with suffix text and recurse on it
      node.nodeValue = afterText;
      replaceTextInNode(node, wordList);
      return;
    }
  }
}

// Injected UI Setup
function createUI() {
  // Global Progress Bar
  globalProgressBar = document.createElement('div');
  globalProgressBar.className = 'sandwich-global-progress';
  document.body.appendChild(globalProgressBar);

  // Floating Widget Card
  floatingWidget = document.createElement('div');
  floatingWidget.className = 'sandwich-floating-widget';

  floatingWidget.innerHTML = `
    <div class="sandwich-widget-header">
      <div class="sandwich-widget-title">
        <span>🥪</span> Sandwich Reading
      </div>
      <div class="sandwich-widget-close" title="隐藏面板">×</div>
    </div>
    <div class="sandwich-widget-body">
      <div class="sandwich-widget-text">正在初始化...</div>
      <div class="sandwich-widget-progress-track">
        <div class="sandwich-widget-progress-fill"></div>
      </div>
    </div>
    <div class="sandwich-widget-footer">
      <button class="sandwich-widget-btn sandwich-widget-btn-primary">停止分析</button>
      <button class="sandwich-widget-btn sandwich-widget-btn-secondary">恢复原文</button>
    </div>
  `;

  document.body.appendChild(floatingWidget);

  // Event handlers
  const closeBtn = floatingWidget.querySelector('.sandwich-widget-close');
  closeBtn.addEventListener('click', () => {
    if (floatingWidget) floatingWidget.style.display = 'none';
  });

  const stopBtn = floatingWidget.querySelector('.sandwich-widget-btn-primary');
  stopBtn.addEventListener('click', () => {
    shouldStop = true;
    stopBtn.style.display = 'none';
    const textNode = floatingWidget.querySelector('.sandwich-widget-text');
    if (textNode) textNode.textContent = `分析已终止。已处理 ${processedBlocksCount}/${totalBlocksCount} 个文本块。`;
  });

  const revertBtn = floatingWidget.querySelector('.sandwich-widget-btn-secondary');
  revertBtn.addEventListener('click', () => {
    revertPage();
  });
}

// Update UI Progress and notify Popup
function updateProgress(percentage, statusText) {
  currentProgressPercent = percentage;
  currentStatusText = statusText;

  if (globalProgressBar) {
    globalProgressBar.style.width = `${percentage}%`;
  }

  if (floatingWidget) {
    const fill = floatingWidget.querySelector('.sandwich-widget-progress-fill');
    const textNode = floatingWidget.querySelector('.sandwich-widget-text');
    if (fill) fill.style.width = `${percentage}%`;
    if (textNode) textNode.textContent = statusText;
  }

  notifyPopup();
}

// Notify the popup about progress changes (in case it is open)
function notifyPopup() {
  chrome.runtime.sendMessage({
    type: 'progress_update',
    percentage: currentProgressPercent,
    statusText: currentStatusText
  }, () => {
    // Suppress runtime.lastError since popup is often closed and listener is not active
    const err = chrome.runtime.lastError;
  });
}

// Remove selection loading/status bubbles
function removeSelectionBubbles() {
  const bubbles = document.querySelectorAll('.sandwich-selection-bubble');
  bubbles.forEach(b => {
    if (b.parentNode) b.parentNode.removeChild(b);
  });
}

// Show loading indicator near the text selection
function showSelectionLoading() {
  removeSelectionBubbles();
  
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    
    if (rect.width === 0 && rect.height === 0) return null;

    const bubble = document.createElement('div');
    bubble.className = 'sandwich-selection-bubble';
    
    const scrollTop = window.pageYOffset || document.documentElement.scrollTop;
    const scrollLeft = window.pageXOffset || document.documentElement.scrollLeft;
    
    // Position bubble above the selection center
    bubble.style.top = `${rect.top + scrollTop - 36}px`;
    bubble.style.left = `${rect.left + scrollLeft + (rect.width / 2)}px`;
    bubble.innerHTML = '<span>⏳ 正在翻译...</span>';
    
    document.body.appendChild(bubble);

    return getSelectionContext(selection, range);
  }
  return null;
}

// Apply translation inline directly to selected text
function applySelectionAnnotation(word, explanation, contextualExplanation, explainLang) {
  removeSelectionBubbles();
  
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    const selectedText = range.toString().trim();
    if (!selectedText) return;

    // Create wrapper and explanation span
    const wrapperSpan = document.createElement('span');
    wrapperSpan.className = 'sandwich-word-highlight';
    wrapperSpan.textContent = selectedText;
    
    const explanationSpan = document.createElement('span');
    explanationSpan.className = 'sandwich-word-explanation';
    explanationSpan.textContent = `(${explanation})`;
    
    wrapperSpan.appendChild(explanationSpan);

    // If we have a contextual explanation, append a tooltip span
    if (contextualExplanation) {
      const tooltipSpan = document.createElement('span');
      tooltipSpan.className = 'sandwich-word-tooltip';
      tooltipSpan.innerHTML = `<strong>在该句中的释义：</strong><br>${contextualExplanation}`;
      wrapperSpan.appendChild(tooltipSpan);
    }

    // Track the parent node so it can be restored on page reset
    const parent = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentNode;
      
    if (parent && parent.nodeType === Node.ELEMENT_NODE) {
      const highestContainer = parent.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, td, div');
      const targetEl = highestContainer || parent;
      
      if (targetEl.__sandwich_original_html === undefined) {
        targetEl.__sandwich_original_html = targetEl.innerHTML;
        modifiedElements.push(targetEl);
      }
    }

    range.deleteContents();
    range.insertNode(wrapperSpan);
    
    // Clear selection
    selection.removeAllRanges();

    // Trigger TTS read-out
    speakText(word, explanation, explainLang);
  }
}

// Show error inside selection bubble
function applySelectionError(error) {
  const bubble = document.querySelector('.sandwich-selection-bubble');
  if (bubble) {
    bubble.className = 'sandwich-selection-bubble error';
    bubble.textContent = `❌ ${error || '翻译失败'}`;
    setTimeout(removeSelectionBubbles, 3000);
  } else {
    alert(`三明治翻译失败: ${error}`);
  }
}

// Keep references to active SpeechSynthesisUtterance objects globally to prevent garbage collection bugs in Chrome/Edge
let activeUtterances = [];

// Speak the text using Web Speech API (SpeechSynthesis)
function speakText(word, explanation, lang = 'zh') {
  if (typeof window.speechSynthesis === 'undefined') return;

  // Cancel any currently speaking speech to avoid overlapping
  window.speechSynthesis.cancel();
  activeUtterances = []; // Reset references

  // Chrome bug fallback: if audio engine is paused, resume it first
  if (window.speechSynthesis.paused) {
    window.speechSynthesis.resume();
  }

  // Create utterance for the word (read 2 times)
  const wordUtterance1 = new SpeechSynthesisUtterance(word);
  wordUtterance1.lang = 'en-US';
  wordUtterance1.rate = 0.85; // Slightly slower for clear learning

  const wordUtterance2 = new SpeechSynthesisUtterance(word);
  wordUtterance2.lang = 'en-US';
  wordUtterance2.rate = 0.85;

  // Create utterance for its explanation
  const expUtterance = new SpeechSynthesisUtterance(explanation);
  expUtterance.lang = lang === 'zh' ? 'zh-CN' : 'en-US';
  expUtterance.rate = 0.95;

  // Store references globally to prevent JavaScript Garbage Collection in Chrome/Edge
  activeUtterances.push(wordUtterance1, wordUtterance2, expUtterance);

  // Try to bind high quality native speech voices if loaded
  const voices = window.speechSynthesis.getVoices();
  const enVoice = voices.find(v => v.lang.startsWith('en'));
  const targetVoice = voices.find(v => v.lang.startsWith(lang === 'zh' ? 'zh' : 'en'));

  if (enVoice) {
    wordUtterance1.voice = enVoice;
    wordUtterance2.voice = enVoice;
  }
  if (targetVoice) {
    expUtterance.voice = targetVoice;
  }

  // Chained execution with natural pauses
  wordUtterance1.onend = () => {
    setTimeout(() => {
      if (typeof window.speechSynthesis !== 'undefined') {
        window.speechSynthesis.speak(wordUtterance2);
      }
    }, 450); // Pause between first and second read-out (450ms)
  };

  wordUtterance2.onend = () => {
    setTimeout(() => {
      if (typeof window.speechSynthesis !== 'undefined') {
        window.speechSynthesis.speak(expUtterance);
      }
    }, 350); // Pause before reading definition (350ms)
  };

  expUtterance.onend = () => {
    // Clear references after playback is fully complete
    activeUtterances = [];
  };

  // Start speaking sequence
  window.speechSynthesis.speak(wordUtterance1);
}

