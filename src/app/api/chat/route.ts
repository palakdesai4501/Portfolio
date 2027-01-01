import { GoogleGenerativeAI } from '@google/generative-ai'
import { NextRequest, NextResponse } from 'next/server'
import { personalKnowledgeBase } from '../../../data/personalKnowledge'

// Initialize AI client only when needed to avoid cold start issues
let genAI: GoogleGenerativeAI | null = null

function getAIClient() {
  if (!genAI && process.env.GEMINI_API_KEY) {
    genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  }
  return genAI
}

// Simple in-memory rate limiting (for production, use Redis or database)
const rateLimitMap = new Map<string, { count: number; resetTime: number }>()

const RATE_LIMIT = {
  MAX_REQUESTS: 20, // Increase limit to reduce conflicts
  WINDOW_MS: 60 * 60 * 1000, // 1 hour
}

// Input limits, so oversized requests can't burn through the Gemini quota
const INPUT_LIMIT = {
  MAX_BODY_CHARS: 64_000, // Whole request body
  MAX_MESSAGE_CHARS: 1000, // Keep in sync with MAX_MESSAGE_CHARS in Chatbot.tsx
  MAX_HISTORY_MESSAGES: 6,
  MAX_HISTORY_CHARS: 2500, // Per history message, longer ones are cut
}

interface HistoryMessage {
  isUser: boolean
  text: string
}

function parseJsonObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body)
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

// Keep only the latest well-formed messages, each cut to a safe length
function sanitizeHistory(history: unknown): HistoryMessage[] {
  if (!Array.isArray(history)) return []

  return history
    .slice(-INPUT_LIMIT.MAX_HISTORY_MESSAGES)
    .filter((msg) => typeof msg?.text === 'string')
    .map((msg) => ({
      isUser: msg.isUser === true,
      text: msg.text.slice(0, INPUT_LIMIT.MAX_HISTORY_CHARS),
    }))
}

function getRateLimitKey(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for')
  const ip = forwarded ? forwarded.split(',')[0] : 'unknown'
  return ip
}

function checkRateLimit(key: string): boolean {
  const now = Date.now()
  const userLimit = rateLimitMap.get(key)

  if (!userLimit || now > userLimit.resetTime) {
    // Reset or create new limit
    rateLimitMap.set(key, {
      count: 1,
      resetTime: now + RATE_LIMIT.WINDOW_MS,
    })
    return true
  }

  if (userLimit.count >= RATE_LIMIT.MAX_REQUESTS) {
    return false // Rate limit exceeded
  }

  userLimit.count++
  return true
}

export async function POST(request: NextRequest) {
  try {
    if (!process.env.GEMINI_API_KEY) {
      console.error('Missing API key in environment')
      return NextResponse.json({ error: 'Chatbot is currently unavailable' }, { status: 500 })
    }

    // Check rate limit
    const rateLimitKey = getRateLimitKey(request)
    if (!checkRateLimit(rateLimitKey)) {
      return NextResponse.json(
        { error: 'Too many requests. Please try again later.' },
        { status: 429 }
      )
    }

    const rawBody = await request.text()
    if (rawBody.length > INPUT_LIMIT.MAX_BODY_CHARS) {
      return NextResponse.json({ error: 'Request is too large' }, { status: 413 })
    }

    const body = parseJsonObject(rawBody)
    if (!body) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
    }

    const { message, conversationHistory } = body

    if (typeof message !== 'string' || !message.trim()) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 })
    }

    if (message.length > INPUT_LIMIT.MAX_MESSAGE_CHARS) {
      return NextResponse.json(
        { error: `Message is too long (max ${INPUT_LIMIT.MAX_MESSAGE_CHARS} characters)` },
        { status: 413 }
      )
    }

    // Limit conversation history to save tokens
    const limitedHistory = sanitizeHistory(conversationHistory)

    const aiClient = getAIClient()
    if (!aiClient) {
      console.error('AI client initialization failed')
      throw new Error('Failed to initialize AI client')
    }

    const model = aiClient.getGenerativeModel({
      model: 'gemini-2.5-flash-lite',
      generationConfig: {
        temperature: 0.7,
        topK: 40,
        topP: 0.95,
        maxOutputTokens: 512, // Reduce token limit for faster responses
      },
    })

    // Build conversation context
    let conversationContext = ''
    if (limitedHistory.length > 0) {
      conversationContext = '\n\nConversation History:\n'
      limitedHistory.forEach((msg) => {
        conversationContext += `${msg.isUser ? 'User' : 'Assistant'}: ${msg.text}\n`
      })
    }

    const prompt = `${personalKnowledgeBase}${conversationContext}

Current User Question: ${message}

Instructions:
1. ANALYZE the conversation history to understand the context and what topic the user might be referring to.

2. If the user says things like "yes", "tell me more", "I want to know more", "more details", "continue", etc., look at the previous conversation to understand what they want more information about, then provide a DETAILED response (4-5 sentences) about that specific topic.

3. If it's a new question about Palak Desai, provide a SHORT, focused answer (2-3 sentences max) and ask a follow-up question.

4. After providing detailed information (when user asks for "more"), ask what other aspect they'd like to explore:
   - "What else would you like to know about this?"
   - "Are you curious about any other aspects of Palak's work?"
   - "Would you like to hear about her other projects/skills/experience?"

5. If the question is NOT about Palak Desai, politely decline and redirect them to ask about Palak instead.

6. Keep responses conversational, engaging, and contextually aware. Remember what you just talked about.

7. Use emojis sparingly but appropriately to make responses more engaging.

Examples:
- If user previously asked about skills and now says "yes" or "tell me more":
  "Great! Palak's technical expertise is quite impressive. She has 95% proficiency in React.js and has used it extensively in projects like GoTravel France and the sustainable e-commerce platform EcoWave. Her JavaScript skills (90%) have been crucial in developing full-stack applications, from mobile travel apps to AI-powered chatbots. She's also highly skilled in modern development practices, having implemented CI/CD pipelines and containerization with Docker during her time at Adaptable Services. What specific technology or project would you like to dive deeper into? 💻"

Answer:`

    const result = await model.generateContent(prompt)
    const response = await result.response
    const text = response.text()

    if (!text || text.trim().length === 0) {
      throw new Error('Empty response from AI model')
    }

    return NextResponse.json({ response: text.trim() })
  } catch (error) {
    console.error('Chatbot API Error:', error)

    let errorMessage = 'Failed to process your message. Please try again.'
    let statusCode = 500

    // Handle specific Google API errors
    if (error instanceof Error) {
      if (error.message.includes('quota') || error.message.includes('Too Many Requests')) {
        errorMessage =
          'Daily API quota exceeded (50 requests/day limit reached). The chatbot will reset tomorrow. Thank you for testing!'
        statusCode = 429
      } else if (error.message.includes('API key')) {
        errorMessage = 'API configuration error. Please contact support.'
        statusCode = 500
      } else if (error.message.includes('timeout')) {
        errorMessage = 'Request timed out. Please try again.'
        statusCode = 504
      }
    }

    return NextResponse.json({ error: errorMessage }, { status: statusCode })
  }
}

// Add GET method for health checks and pre-warming
// Public endpoint: never expose configuration details here
export async function GET() {
  getAIClient() // Keeps the function warm
  return NextResponse.json({ status: 'ready' })
}
