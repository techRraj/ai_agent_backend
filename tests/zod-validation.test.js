import { test } from 'node:test';
import assert from 'node:assert';
import { z } from 'zod';

const MessageSchema = z.object({
  message: z.string().min(1, 'Message cannot be empty'),
  sessionId: z.string().optional(),
  preferredLanguage: z.enum(['eng', 'hin', 'hin-eng']).optional().default('hin-eng'),
});

const LeadSchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(10),
  email: z.string().email().optional().or(z.literal('')).optional(),
  message: z.string().min(1),
  interest: z.string().optional(),
});

test('MessageSchema: accepts valid message', () => {
  const result = MessageSchema.safeParse({ message: 'Hello' });
  assert.ok(result.success);
  assert.equal(result.data.preferredLanguage, 'hin-eng'); // default
});

test('MessageSchema: rejects empty message', () => {
  const result = MessageSchema.safeParse({ message: '' });
  assert.ok(!result.success);
});

test('LeadSchema: accepts valid lead', () => {
  const result = LeadSchema.safeParse({
    name: 'Raj',
    phone: '9876543210',
    message: 'Interested in property',
  });
  assert.ok(result.success);
});

test('LeadSchema: rejects short phone', () => {
  const result = LeadSchema.safeParse({
    name: 'Raj',
    phone: '123',
    message: 'Hi',
  });
  assert.ok(!result.success);
});

test('LeadSchema: rejects invalid email when provided', () => {
  const result = LeadSchema.safeParse({
    name: 'Raj',
    phone: '9876543210',
    email: 'not-an-email',
    message: 'Hi',
  });
  assert.ok(!result.success);
});