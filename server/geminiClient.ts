import { GoogleGenAI, Type } from '@google/genai';

export const ADULT_MODERATION_MODEL = 'gemini-4-hydrogen';

export const ADULT_MODERATION_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    flagged: {
      type: Type.BOOLEAN,
      description:
        'True ONLY when pornographic, sexually explicit, non-consensual sexual, or prohibited explicit adult sexual content is present.',
    },
    category: {
      type: Type.STRING,
      description:
        'Normalized detection category: none, pornography, explicit_nudity, sexual_acts, explicit_fetish, or sexually_explicit_metadata.',
    },
    severity: {
      type: Type.STRING,
      description: 'Severity level: none, low, medium, high, or critical.',
    },
    confidence: {
      type: Type.NUMBER,
      description: 'Confidence score from 0 to 100.',
    },
    reason: {
      type: Type.STRING,
      description:
        'Concise factual moderation explanation (max 220 characters) summarizing why the video was flagged or cleared.',
    },
  },
  required: ['flagged', 'category', 'severity', 'confidence', 'reason'],
};

export function createServerGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Ensure GEMINI_API_KEY is set in the runtime environment.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}
