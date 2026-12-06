import express, { Express } from 'express';
import { createServer } from 'http';
import { Server, Socket } from 'socket.io';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import Anthropic from '@anthropic-ai/sdk';
import { getResponseText } from './utils/anthropicResponse';
import { MCPClient } from './MCPClient.js';
import { config } from './config';
import { sampleQuestions } from './data/SampleQuestions';
import { contentSafetyService } from './services/ContentSafety';
import { ContentSafetyError, ModelRefusalError } from './utils/errors';
import { LegalService } from './services/LegalService';
import { handleLegalDocumentRequest } from './routes/legal';
import { validateAccessCode } from './middleware/AccessControl';
import { verifyRequestSignature } from './utils/crypto';
import { initializeDatabase } from './db/database';
import { initializeQigongDatabase } from './db/qigongDatabase';
import conversationRoutes from './routes/conversations';
import adminRoutes from './routes/admin';
import CacheFactory from './cache/CacheFactory';
import { ContextEngine } from './services/ContextEngine';
import { McpSession } from './services/McpSession';
import { getContextConfig } from './config/contextEngine';

// Load environment variables
dotenv.config();

// Initialize Express app
const app: Express = express();
app.use(cors(config.server.cors));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Apply access control middleware only to specific routes that need it
// Most conversation management should be available to authenticated users
app.use((req, res, next) => {
  // Skip access code validation for:
  // - Health check
  // - Viewing shared conversations (public) - both /shared/ and /api/conversations/shared/
  // - All conversation management (sharing, unsharing, etc.) - users manage their own conversations
  // - Admin routes (they have their own access control)
  // - Uploaded images (public access for image display)
  if (req.path === '/health' ||
      req.path.startsWith('/api/conversations/') ||
      req.path.startsWith('/api/admin/') ||
      req.path.startsWith('/shared/') ||
      req.path.startsWith('/uploads/') ||
      req.path === '/qigong') {
    return next();
  }

  // Only require access codes for other sensitive operations
  validateAccessCode(req, res, next);
});

// Add conversation sharing routes (public access)
app.use('/api/conversations', conversationRoutes);

// Serve uploaded images statically (public access for image display)
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// Serve test files (for debugging)
app.use(express.static(path.join(__dirname, '../../')));

// Add admin routes (requires admin access code)
app.use('/api/admin', adminRoutes);

// Add public route for shared conversations (serves frontend)
app.get('/shared/:shareId', (req, res) => {
  // Serve a simple HTML page that loads the frontend React app
  // The React router will handle the /shared/:shareId route
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Shared Conversation - Yitam</title>
      <style>
        body {
          margin: 0;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', sans-serif;
          background: #f5f5f5;
        }
        .loading {
          display: flex;
          justify-content: center;
          align-items: center;
          height: 100vh;
          flex-direction: column;
        }
        .spinner {
          border: 4px solid #f3f3f3;
          border-top: 4px solid #5D4A38;
          border-radius: 50%;
          width: 40px;
          height: 40px;
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
      </style>
    </head>
    <body>
      <div class="loading">
        <div class="spinner"></div>
        <p style="margin-top: 20px; color: #5D4A38;">Loading shared conversation...</p>
      </div>
      <script>
        // Redirect to the frontend application
        const clientUrl = '${process.env.CLIENT_URL || 'http://localhost:3001'}';
        window.location.href = clientUrl + '/shared/${req.params.shareId}';
      </script>
    </body>
    </html>
  `);
});

// Add qigong page route (serves frontend)
app.get('/qigong', (req, res) => {
  // Serve a simple HTML page that loads the frontend React app
  // The React router will handle the /qigong route
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Qigong Management - Yitam</title>
      <style>
        body {
          margin: 0;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', sans-serif;
          background: #f5f5f5;
        }
        .loading {
          display: flex;
          justify-content: center;
          align-items: center;
          height: 100vh;
          flex-direction: column;
        }
        .spinner {
          border: 4px solid #f3f3f3;
          border-top: 4px solid #5D4A38;
          border-radius: 50%;
          width: 40px;
          height: 40px;
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
      </style>
    </head>
    <body>
      <div class="loading">
        <div class="spinner"></div>
        <p style="margin-top: 20px; color: #5D4A38;">Loading qigong management...</p>
      </div>
      <script>
        // Redirect to the frontend application
        const clientUrl = '${process.env.CLIENT_URL || 'http://localhost:3001'}';
        const urlParams = new URLSearchParams(window.location.search);
        const accessCode = urlParams.get('access_code');
        const qigongUrl = clientUrl + '/qigong' + (accessCode ? '?access_code=' + encodeURIComponent(accessCode) : '');
        window.location.href = qigongUrl;
      </script>
    </body>
    </html>
  `);
});

const PORT = config.server.port;

// Create HTTP server
const server = createServer(app);

// Initialize Socket.IO
const io = new Server(server, {
  cors: {
    origin: config.server.cors.origin,
    methods: config.server.cors.methods,
    credentials: config.server.cors.credentials,
    allowedHeaders: config.server.cors.allowedHeaders
  },
  allowEIO3: true,
  transports: ['polling', 'websocket'],
  pingTimeout: 60000, // Increase ping timeout to 60 seconds
  pingInterval: 25000, // Set ping interval to 25 seconds
  connectTimeout: 45000 // Increase connection timeout to 45 seconds
});

// Add Socket.IO middleware for Google authentication
io.use((socket, next) => {
  const userEmail = socket.handshake.headers['x-user-email'] as string;
  const userName = socket.handshake.headers['x-user-name'] as string;
  const apiKey = socket.handshake.headers['x-api-key'] as string;
  
  if (!userEmail || !userName) {
    return next(new Error('User authentication required'));
  }

  // Allow connection without API key initially
  socket.data.user = { email: userEmail, name: userName };
  
  // If API key is provided, validate and store it
  if (apiKey) {
    socket.data.user.apiKey = apiKey;
  }
  
  next();
});

// Initialize services
const legalService = LegalService.getInstance();

// Initialize Context Engine
let contextEngine: ContextEngine | null = null;
const initializeContextEngine = async (): Promise<void> => {
  if (process.env.CONTEXT_ENGINE_ENABLED === 'true') {
    try {
      const contextConfig = getContextConfig();
      contextEngine = new ContextEngine(contextConfig.contextEngine);
      await contextEngine.initialize();
      console.log('Context Engine initialized successfully');
    } catch (error) {
      console.error('Failed to initialize Context Engine:', error);
      console.log('Continuing without Context Engine - using direct Anthropic API');
    }
  } else {
    console.log('Context Engine disabled - using direct Anthropic API');
  }
};

// Error messages for different languages
const ERROR_MESSAGES = {
  restricted_content: {
    en: 'I apologize, but I cannot process this request as it contains restricted content. For your safety and compliance with our policies, I cannot provide advice or information about: medical conditions, financial investments, legal matters, or engage in product marketing.',
    vi: 'Xin lỗi, tôi không thể xử lý yêu cầu này vì nó chứa nội dung bị hạn chế. Để đảm bảo an toàn và tuân thủ chính sách của chúng tôi, tôi không thể cung cấp tư vấn hoặc thông tin về: các vấn đề y tế, đầu tư tài chính, vấn đề pháp lý, hoặc tham gia tiếp thị sản phẩm.'
  },
  invalid_content: {
    en: 'I apologize, but I cannot process this request as it contains invalid content.',
    vi: 'Xin lỗi, tôi không thể xử lý yêu cầu này vì nó chứa nội dung không hợp lệ.'
  },
  prompt_injection: {
    en: 'I apologize, but I need to stop here as the response would contain restricted content. Is there something else I can help you with?',
    vi: 'Xin lỗi, tôi cần dừng lại vì câu trả lời sẽ chứa nội dung bị hạn chế. Tôi có thể giúp gì khác không?'
  },
  refusal: {
    en: 'Sorry, I cannot answer this request. Please rephrase your question or ask about something else.',
    vi: 'Xin lỗi, tôi không thể trả lời yêu cầu này. Bạn vui lòng diễn đạt lại câu hỏi hoặc hỏi về chủ đề khác.'
  },
  general_error: {
    en: 'Sorry, I encountered an error processing your request.',
    vi: 'Xin lỗi, đã xảy ra lỗi khi xử lý yêu cầu của bạn.'
  },
  overloaded: {
    en: 'Claude API is currently experiencing high traffic. Please try again in a few moments.',
    vi: 'Hệ thống đang tải cao. Vui lòng thử lại sau vài phút.'
  },
  rate_limit: {
    en: 'Rate limit exceeded. Please try again later.',
    vi: 'Đã vượt quá giới hạn yêu cầu. Vui lòng thử lại sau.'
  },
  auth_error: {
    en: 'Authentication error. Please check your API key configuration.',
    vi: 'Lỗi xác thực. Vui lòng kiểm tra cấu hình API key.'
  },
  bad_request: {
    en: 'Sorry, there was an error processing your request. The input may be too long or contain unsupported content.',
    vi: 'Xin lỗi, đã xảy ra lỗi khi xử lý yêu cầu. Đầu vào có thể quá dài hoặc chứa nội dung không được hỗ trợ.'
  },
  credit_balance: {
    en: 'Your Anthropic API credit balance is too low. Please visit Plans & Billing to upgrade or purchase more credits.',
    vi: 'Số dư tín dụng API Anthropic của bạn quá thấp. Vui lòng truy cập Kế hoạch & Thanh toán để nâng cấp hoặc mua thêm tín dụng.'
  }
};

// Socket.IO connection handler
io.on('connection', (socket: Socket) => {
  console.log('A user connected:', socket.id);

  // Initialize Anthropic client only when API key is available
  let anthropic: Anthropic | null = null;
  if (socket.data.user.apiKey) {
    anthropic = new Anthropic({
      apiKey: socket.data.user.apiKey,
    });
  }

  // This socket's MCP client: the tools (RAG) and the persona go through it.
  // Connecting takes seconds; chat messages wait for it with mcp.ready().
  const mcpServerPath = process.env.MCP_SERVER_PATH?.trim();
  const mcp = new McpSession(mcpServerPath, apiKey => new MCPClient(apiKey), socket.id);

  if (mcpServerPath && socket.data.user.apiKey) {
    mcp.connect(socket.data.user.apiKey);
  } else {
    console.log(`[${socket.id}] No MCP server path or API key yet: MCP connects once both are there`);
  }

  // Handle API key updates
  socket.on('update-api-key', (apiKey: string) => {
    socket.data.user.apiKey = apiKey;
    anthropic = new Anthropic({
      apiKey: apiKey,
    });
    // A socket opened without a key has no MCP client until now.
    mcp.connect(apiKey);
  });

  // Handle legal document requests
  socket.on('get-legal-document', (documentType: string) => {
    handleLegalDocumentRequest(socket, documentType);
  });

  // Send sample questions when requested
  socket.on('get-sample-questions', (limit: number = 6) => {
    console.log(`Sample questions requested with limit: ${limit}`);
    
    // Randomly select items from the sampleQuestions array
    const shuffled = [...sampleQuestions].sort(() => 0.5 - Math.random());
    const selectedQuestions = shuffled.slice(0, Math.min(limit, sampleQuestions.length));
    
    socket.emit('sample-questions', selectedQuestions);
  });

  // Get available personas when requested
  socket.on('get-personas', async () => {
    console.log('Available personas requested');

    const mcpClient = await mcp.ready();
    if (mcpClient) {
      const personas = mcpClient.getAvailablePersonas();
      socket.emit('available-personas', personas);
    } else {
      socket.emit('available-personas', []);
    }
  });

  // Handle chat messages
  socket.on('chat-message', async (data: { message: string; personaId?: string; chatId?: string }) => {
    try {
      const userMessage = data.message;
      const personaId = data.personaId;
      // Use provided chatId or generate a session-based one
      const chatId = data.chatId || `${socket.data.user.email}_${socket.id}`;

      console.log('Received message:', userMessage);
      if (personaId) {
        console.log('Using persona:', personaId);
      }
      console.log('Chat ID:', chatId);

      // Check if API key is available
      if (!socket.data.user.apiKey) {
        socket.emit('error', {
          type: 'auth_error',
          message: ERROR_MESSAGES.auth_error.vi
        });
        return;
      }

      // Initialize Anthropic client if not already initialized
      if (!anthropic) {
        anthropic = new Anthropic({
          apiKey: socket.data.user.apiKey,
        });
      }
      
      const startTime = Date.now();
      
      // Only enable AI safety if explicitly turned on in environment
      const enableAiSafety = process.env.ENABLE_AI_CONTENT_SAFETY === 'true';
      
      // Initialize content safety service with client's API key
      if (enableAiSafety) {
        contentSafetyService.initializeAiClient(socket.data.user.apiKey);
        contentSafetyService.enableAiContentSafety(true);
        console.log('AI-based content safety check enabled with client API key');
      } else {
        contentSafetyService.enableAiContentSafety(false);
        console.log('AI-based content safety check disabled');
      }

      // Validate and sanitize incoming message
      let sanitizedMessage = userMessage;
      try {
        await contentSafetyService.validateContent(userMessage);
        sanitizedMessage = contentSafetyService.sanitizeContent(userMessage);
      } catch (error) {
        if (error instanceof Error) {
          if (error.message.includes('credit balance is too low')) {
            socket.emit('error', {
              type: 'credit_balance',
              message: ERROR_MESSAGES.credit_balance.vi
            });
            return;
          }
          if (error instanceof ContentSafetyError) {
            console.log(`Content safety error detected in user input: ${error.message}, code: ${error.code}`);
            
            // Get appropriate error message based on the error code
            let errorMessage = ERROR_MESSAGES.invalid_content[error.language];
            
            // Use more specific error messages when available
            if (error.code === 'medical_advice' || error.code === 'financial_advice' || 
                error.code === 'legal_advice' || error.code === 'product_marketing') {
              errorMessage = ERROR_MESSAGES.restricted_content[error.language];
            } else if (error.code === 'prompt_injection') {
              errorMessage = ERROR_MESSAGES.prompt_injection[error.language];
            }
            
            // Over `error`, not `bot-response`: the client has no listener for
            // `bot-response`, so this verdict used to reach the user as silence.
            // `bot-response-error` would not do either — nothing has been
            // announced yet, so there is no pending reply for it to attach to.
            socket.emit('error', {
              type: error.code === 'prompt_injection' ? 'prompt_injection' : 'restricted_content',
              message: errorMessage
            });
            return;
          }
        }
        throw error;
      }
      
      // Generate a unique message ID for this response
      const messageId = Date.now().toString();
      
      // Let the client know we're starting a response
      socket.emit('bot-response-start', { id: messageId });

      // Set a timeout for the MCP tool call
      const toolCallTimeout = setTimeout(() => {
        if (!socket.disconnected) {
          console.log('Tool call taking too long, sending timeout notification to client');
          socket.emit('tool-call-timeout', { id: messageId });
        }
      }, 60000); // 60 second timeout (increased from 30 seconds)

      let responseBuffer = '';
      // Flag to track if a content safety error occurred
      let safetyErrorOccurred = false;
      
      // Use the MCP client, waiting for it if it is still connecting: without
      // it the reply has neither tools (RAG) nor the persona.
      const mcpClient = await mcp.ready();
      if (mcpClient) {
        try {
          // Get optimized context from context engine if available
          let optimizedContext: Array<{ role: 'user' | 'assistant'; content: string }> | undefined;
          if (contextEngine) {
            await contextEngine.createConversation(chatId, socket.data.user.email);
            await contextEngine.addMessage(chatId, Date.now(), {
              role: 'user',
              content: sanitizedMessage
            });

            // Get optimized context window
            const contextWindow = await contextEngine.getOptimizedContext(chatId, sanitizedMessage);

            // Convert context window to message format for MCP client
            optimizedContext = [
              ...contextWindow.recentMessages
                .filter(msg => msg.content && typeof msg.content === 'string' && msg.content.trim())
                .map(msg => ({
                  role: msg.role as 'user' | 'assistant',
                  content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
                })),
              ...contextWindow.relevantHistory
                .filter(msg => msg.content && typeof msg.content === 'string' && msg.content.trim())
                .map(msg => ({
                  role: msg.role as 'user' | 'assistant',
                  content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
                }))
            ];

            // If no context messages exist (first message), add the current user message
            if (optimizedContext.length === 0) {
              optimizedContext.push({
                role: 'user',
                content: sanitizedMessage
              });
            }

            console.log(`Context Engine: Providing ${optimizedContext.length} optimized messages to MCP client (${contextWindow.totalTokens} tokens, ${(contextWindow.compressionRatio * 100).toFixed(1)}% compression)`);
          }

          // Process message using MCP client with optimized context
          await mcpClient.processQueryWithStreaming(
            sanitizedMessage,
            async (chunk) => {
              try {
                // Use different validation based on whether AI safety is enabled
                if (enableAiSafety) {
                  // Full AI-based validation
                  await contentSafetyService.validateResponse(responseBuffer + chunk, 'vi');
                } else {
                  // Fast prompt injection check only
                  const isSafe = contentSafetyService.checkPromptInjectionOnly(responseBuffer + chunk, 'vi');
                  if (!isSafe) {
                    console.log(`Content safety error detected in AI response - prompt injection attempt`);
                    safetyErrorOccurred = true;
                    socket.emit('bot-response-end', { 
                      id: messageId,
                      error: true, 
                      errorMessage: ERROR_MESSAGES.prompt_injection['vi']
                    });
                    return false; // Stop streaming
                  }
                }
                
                // Update the buffer with this chunk
                responseBuffer += chunk;
                
                // Emit the response chunk to the client
                socket.emit('bot-response-chunk', {
                  id: messageId,
                  text: chunk,
                });
                
                return true; // Continue streaming
              } catch (error) {
                if (error instanceof ContentSafetyError) {
                  console.log(`Content safety error detected in AI response: ${error.message}, code: ${error.code}`);
                  safetyErrorOccurred = true;
                  
                  // Get appropriate error message based on the error code
                  let errorMessage = ERROR_MESSAGES.invalid_content[error.language];
                  
                  // Use more specific error messages when available
                  if (error.code === 'medical_advice' || error.code === 'financial_advice' || 
                      error.code === 'legal_advice' || error.code === 'product_marketing') {
                    errorMessage = ERROR_MESSAGES.restricted_content[error.language];
                  } else if (error.code === 'prompt_injection') {
                    errorMessage = ERROR_MESSAGES.prompt_injection[error.language];
                  }
                  
                  socket.emit('bot-response-end', { 
                    id: messageId,
                    error: true, 
                    errorMessage
                  });
                  
                  return false; // Stop streaming
                } else {
                  console.error('Error validating content during streaming response:', error);
                  throw error;
                }
              }
            },
            chatId, // Pass the actual chat ID
            personaId, // Pass persona ID if provided
            optimizedContext // Pass optimized context from context engine
          );
          
          // Clear the timeout since we got a response
          clearTimeout(toolCallTimeout);
          
          // If no safety error occurred, finalize the response
          if (!safetyErrorOccurred) {
            // Store assistant response in context engine if available
            if (contextEngine && responseBuffer) {
              try {
                await contextEngine.addMessage(chatId, Date.now() + 1, {
                  role: 'assistant',
                  content: responseBuffer
                });
              } catch (error) {
                console.error('Error storing MCP assistant response in context engine:', error);
              }
            }

            socket.emit('bot-response-end', {
              id: messageId,
              text: responseBuffer,
              responseTime: Date.now() - startTime
            });
          }
        } catch (err) {
          console.error('Error with MCP client:', err);
          clearTimeout(toolCallTimeout);
          
          // Check for rate limit errors
          const isRateLimitError = err instanceof Error && 
            (err.message.includes('rate limit') || 
             (err as any)?.type === 'rate_limit_error' ||
             err.message.includes('429'));
          
          if (isRateLimitError) {
            // For rate limit errors, emit the specific error event
            socket.emit('bot-response-error', { 
              id: messageId,
              error: {
                type: 'rate_limit_error',
                message: 'Rate limit exceeded'
              }
            });
          } else {
            // Send appropriate error message to client
            let errorMessage = ERROR_MESSAGES.general_error.vi;
            if (err instanceof ModelRefusalError) {
              errorMessage = ERROR_MESSAGES.refusal.vi;
            } else if (err instanceof Error && err.message.includes('overloaded')) {
              errorMessage = ERROR_MESSAGES.overloaded.vi;
            }
            
            socket.emit('bot-response-end', { 
              id: messageId,
              error: true, 
              errorMessage
            });
          }
        }
      } else {
        if (mcpServerPath) {
          console.warn(`[${socket.id}] MCP not connected: answering without tools (RAG) or persona`);
        }
        try {
          // Use Context Engine if available, otherwise fall back to direct Anthropic API
          let stream;

          if (contextEngine) {
            // Use context-aware processing
            console.log('Using Context Engine for enhanced conversation processing');

            // Create conversation if it doesn't exist
            await contextEngine.createConversation(chatId, socket.data.user.email);

            // Store the user message in context engine
            await contextEngine.addMessage(chatId, Date.now(), {
              role: 'user',
              content: sanitizedMessage
            });

            // Get optimized context
            const contextWindow = await contextEngine.getOptimizedContext(chatId, sanitizedMessage);

            // Combine all context messages and ensure current user message is included
            const allContextMessages = [
              ...contextWindow.recentMessages,
              ...contextWindow.relevantHistory
            ];

            // If no context messages exist (first message), add the current user message
            if (allContextMessages.length === 0) {
              allContextMessages.push({
                role: 'user',
                content: sanitizedMessage
              });
            }

            console.log(`Context optimization: Using ${allContextMessages.length} messages with ${contextWindow.totalTokens} tokens`);

            // Create system message from summaries and key facts
            let systemMessage = '';
            if (contextWindow.summaries.length > 0) {
              systemMessage += 'Previous conversation context:\n';
              systemMessage += contextWindow.summaries.map(s => s.summary).join('\n');
              systemMessage += '\n\n';
            }
            if (contextWindow.keyFacts.length > 0) {
              systemMessage += 'Key facts from conversation:\n';
              systemMessage += contextWindow.keyFacts.map(f => f.factText).join('\n');
              systemMessage += '\n\n';
            }
            if (systemMessage) {
              systemMessage += 'Please respond naturally while being aware of this context.';
            }

            // Filter and validate messages before sending to Anthropic API
            const validMessages = allContextMessages
              .filter(msg => msg.role === 'user' || msg.role === 'assistant') // Filter out system messages
              .filter(msg => msg.content && typeof msg.content === 'string' && msg.content.trim()) // Filter out empty content
              .map(msg => ({
                role: msg.role as 'user' | 'assistant',
                content: msg.content
              }));

            // Ensure we have at least one valid message
            if (validMessages.length === 0) {
              console.error('No valid messages to send to Anthropic API');
              socket.emit('bot-response-end', {
                id: messageId,
                error: true,
                errorMessage: 'Không có tin nhắn hợp lệ để xử lý.'
              });
              return;
            }

            console.log(`Sending ${validMessages.length} valid messages to Anthropic API`);

            // Use optimized context for Anthropic API call
            stream = await anthropic.messages.stream({
              model: config.model.name,
              max_tokens: Math.min(config.model.maxTokens, config.model.tokenLimits?.[config.model.name] || config.model.tokenLimits?.default || 4000),
              messages: validMessages,
              // Include context summary if available
              system: systemMessage || undefined
            });
          } else {
            // Fall back to direct Anthropic API
            console.log('Using direct Anthropic API (Context Engine not available)');
            stream = await anthropic.messages.stream({
              model: config.model.name,
              max_tokens: Math.min(config.model.maxTokens, config.model.tokenLimits?.[config.model.name] || config.model.tokenLimits?.default || 4000),
              messages: [
                { role: 'user', content: sanitizedMessage }
              ],
            });
          }
          
          for await (const chunk of stream) {
            if (chunk.type === 'content_block_delta' && chunk.delta.type === 'text_delta') {
              try {
                // Use different validation based on whether AI safety is enabled
                if (enableAiSafety) {
                  // Full AI-based validation
                  await contentSafetyService.validateResponse(responseBuffer + chunk.delta.text, 'vi');
                } else {
                  // Fast prompt injection check only
                  const isSafe = contentSafetyService.checkPromptInjectionOnly(responseBuffer + chunk.delta.text, 'vi');
                  if (!isSafe) {
                    console.log(`Content safety error detected in AI response - prompt injection attempt`);
                    safetyErrorOccurred = true;
                    socket.emit('bot-response-end', { 
                      id: messageId,
                      error: true, 
                      errorMessage: ERROR_MESSAGES.prompt_injection['vi']
                    });
                    break; // Stop processing
                  }
                }
                
                // Update the buffer with this chunk
                responseBuffer += chunk.delta.text;
                
                // Emit the response chunk to the client
                socket.emit('bot-response-chunk', {
                  id: messageId,
                  text: chunk.delta.text,
                });
              } catch (error) {
                if (error instanceof ContentSafetyError) {
                  console.log(`Content safety error detected in AI response: ${error.message}, code: ${error.code}`);
                  safetyErrorOccurred = true;
                  
                  // Get appropriate error message based on the error code
                  let errorMessage = ERROR_MESSAGES.invalid_content[error.language];
                  
                  // Use more specific error messages when available
                  if (error.code === 'medical_advice' || error.code === 'financial_advice' || 
                      error.code === 'legal_advice' || error.code === 'product_marketing') {
                    errorMessage = ERROR_MESSAGES.restricted_content[error.language];
                  } else if (error.code === 'prompt_injection') {
                    errorMessage = ERROR_MESSAGES.prompt_injection[error.language];
                  }
                  
                  socket.emit('bot-response-end', { 
                    id: messageId,
                    error: true, 
                    errorMessage
                  });
                  
                  break; // Stop processing
                } else {
                  console.error('Error validating content during streaming response:', error);
                  throw error;
                }
              }
            } else if (chunk.type === 'message_delta' && chunk.delta.stop_reason === 'refusal') {
              // Ends the reply through the catch below; see ModelRefusalError.
              throw new ModelRefusalError(chunk.delta.stop_details?.category);
            }
          }
          
          // If no safety error occurred, signal that the streaming has completed
          if (!safetyErrorOccurred) {
            // Store assistant response in context engine if available
            if (contextEngine && responseBuffer) {
              try {
                await contextEngine.addMessage(chatId, Date.now() + 1, {
                  role: 'assistant',
                  content: responseBuffer
                });
              } catch (error) {
                console.error('Error storing assistant response in context engine:', error);
              }
            }

            socket.emit('bot-response-end', {
              id: messageId,
              text: responseBuffer,
              responseTime: Date.now() - startTime
            });
          }
          
          clearTimeout(toolCallTimeout);
        } catch (error) {
          console.error('Error processing stream through Anthropic API:', error);
          clearTimeout(toolCallTimeout);
          
          // Check for rate limit errors
          const isRateLimitError = error instanceof Error && 
            (error.message.includes('rate limit') || 
             (error as any)?.type === 'rate_limit_error' ||
             error.message.includes('429'));
          
          if (isRateLimitError) {
            // For rate limit errors, emit the specific error event
            socket.emit('bot-response-error', { 
              id: messageId,
              error: {
                type: 'rate_limit_error',
                message: 'Rate limit exceeded'
              }
            });
          } else {
            // Same mapping the MCP branch has always had. Without it the two
            // branches answered an overloaded API differently, and which message
            // the user saw depended on whether MCP happened to be connected.
            let errorMessage = ERROR_MESSAGES.general_error.vi;
            if (error instanceof ModelRefusalError) {
              errorMessage = ERROR_MESSAGES.refusal.vi;
            } else if (error instanceof Error && error.message.includes('overloaded')) {
              errorMessage = ERROR_MESSAGES.overloaded.vi;
            }

            socket.emit('bot-response-end', { 
              id: messageId,
              error: true, 
              errorMessage
            });
          }
        }
      }
    } catch (error: any) {
      console.error('Error processing message:', error);
      
      const language = error instanceof ContentSafetyError ? error.language : 'en';
      let errorMessage = ERROR_MESSAGES.general_error[language];
      
      // Check for specific Claude API errors
      if (error?.status === 529 || (error?.error?.type === "overloaded_error")) {
        errorMessage = ERROR_MESSAGES.overloaded[language];
      } else if (error?.status === 400) {
        errorMessage = ERROR_MESSAGES.bad_request[language];
      } else if (error?.status === 401) {
        errorMessage = ERROR_MESSAGES.auth_error[language];
      } else if (error?.status === 429) {
        errorMessage = ERROR_MESSAGES.rate_limit[language];
      }
      
      // See above: `bot-response` is not a listened-for event.
      socket.emit('error', {
        type: 'general_error',
        message: errorMessage
      });
    }
  });

  // Handle title generation request
  socket.on('generate-title', async (data: { conversation: string; topicId: number }) => {
    try {
      console.log(`Title generation requested for topic ${data.topicId}`);
      
      // Check if API key is available
      if (!socket.data.user.apiKey || !anthropic) {
        console.error('Cannot generate title: API key missing or Anthropic client not initialized');
        socket.emit('title-generation-error', { 
          message: 'API key missing or not initialized',
          topicId: data.topicId 
        });
        return;
      }
      
      // Check if conversation is too short
      if (!data.conversation || data.conversation.length < 20) {
        console.error('Conversation too short for title generation');
        socket.emit('title-generation-error', { 
          message: 'Conversation too short for title generation',
          topicId: data.topicId 
        });
        return;
      }
      
      // Prepare the prompt for title generation
      const prompt = `Dưới đây là một đoạn hội thoại. Hãy tạo một tiêu đề ngắn gọn (không quá 50 ký tự) mô tả nội dung chính của cuộc trò chuyện này. Tiêu đề phải bằng tiếng Việt, có ý nghĩa và dễ hiểu.

Hội thoại:
${data.conversation}

Tiêu đề:`;
      
      // Use Anthropic API to generate the title
      try {
        console.log(`Sending title generation request to Claude API for topic ${data.topicId}`);
        const response = await anthropic.messages.create({
          // Haiku 5.5 thinks by default, and thinking counts toward max_tokens,
          // so a limit sized for the title alone can run out before any text.
          // Titling is short and mechanical: at effort 'low' the model can skip
          // thinking on it, and the headroom covers the times it doesn't.
          // Unused headroom is not billed.
          model: "claude-haiku-5-5",
          max_tokens: 1024,
          output_config: { effort: 'low' },
          messages: [
            { role: 'user', content: prompt }
          ],
        });
        
        // Extract and clean up the generated title. A declined response's
        // partial text is not a title; it takes the fallback below.
        let title = "";
        if (response.content && response.content.length > 0 && response.stop_reason !== 'refusal') {
          title = (getResponseText(response) ?? '').trim();
        }
        
        // Handle empty response
        if (!title) {
          console.error('Claude returned empty title content');
          socket.emit('title-generation-error', { 
            message: 'Empty title generated',
            topicId: data.topicId 
          });
          // Use a fallback title
          socket.emit('title-generation-success', {
            title: "New Conversation",
            topicId: data.topicId
          });
          return;
        }
        
        // Remove quotes if present
        if (title.startsWith('"') && title.endsWith('"')) {
          title = title.substring(1, title.length - 1);
        }
        
        // Limit title length if necessary
        if (title.length > 100) {
          title = title.substring(0, 97) + '...';
        }
        
        console.log(`Generated title: "${title}" for topic ${data.topicId}`);
        
        // Emit success event with the generated title
        socket.emit('title-generation-success', {
          title,
          topicId: data.topicId
        });
      } catch (error) {
        console.error('Error generating title with Claude API:', error);
        socket.emit('title-generation-error', { 
          message: 'Error generating title with API',
          topicId: data.topicId,
          error: error instanceof Error ? error.message : 'Unknown error'
        });
        // Use a fallback title
        socket.emit('title-generation-success', {
          title: "New Conversation",
          topicId: data.topicId
        });
      }
    } catch (error) {
      console.error('Error in title generation handler:', error);
      socket.emit('title-generation-error', { 
        message: 'Server error in title generation',
        topicId: data.topicId 
      });
      // Use a fallback title
      socket.emit('title-generation-success', {
        title: "New Conversation",
        topicId: data.topicId
      });
    }
  });

  // Handle user disconnection
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
    // Each socket spawned its own MCP server process; stop it.
    mcp.close();
  });
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

// Initialize databases, cache, and context engine, then start the server
Promise.all([
  initializeDatabase(),
  initializeQigongDatabase(),
  CacheFactory.createCache(),
  initializeContextEngine()
])
  .then(([, , cache]) => {
    const cacheInfo = CacheFactory.getCacheInfo();
    console.log('Databases, cache, and context engine initialized successfully');
    console.log(`Cache type: ${cacheInfo.type} (${cacheInfo.environment} environment)`);
    console.log(`Context Engine: ${contextEngine ? 'Enabled' : 'Disabled'}`);

    // Start the server
    server.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
      console.log(`Cache status: ${cache.isAvailable() ? 'Available' : 'Unavailable'} (${cacheInfo.type})`);
      console.log(`Context Engine status: ${contextEngine ? 'Active' : 'Inactive'}`);
    });
  })
  .catch((error) => {
    console.error('Failed to initialize services:', error);
    // Start server anyway with degraded functionality
    server.listen(PORT, () => {
      console.log(`Server running on port ${PORT} (degraded mode - no cache)`);
    });
  });

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down gracefully');
  const cache = CacheFactory.getInstance();
  if (cache) {
    await cache.disconnect();
  }
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, shutting down gracefully');
  const cache = CacheFactory.getInstance();
  if (cache) {
    await cache.disconnect();
  }
  process.exit(0);
});