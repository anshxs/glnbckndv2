import { NextResponse } from 'next/server';

export async function POST() {
  return NextResponse.json(
    { success: false, error: 'Removed; OCR runs on-device via PointrrMatchOcrService.' },
    { status: 410 },
  );
}
