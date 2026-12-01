import mongoose from 'mongoose'

// ================================================================
// INKLOOM AI — WEBHOOK EVENT & AUDIT LOG MODEL
// ================================================================

const WebhookEventSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: true,
      unique: true
    },
    idempotencyKey: {
      type: String,
      required: true
    },
    brandProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BrandProfile',
      index: true,
      required: false
    },
    checkId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ContentCheck',
      required: false
    },
    checkTitle: {
      type: String,
      default: 'Brand Content Check'
    },
    brandProfileName: {
      type: String,
      default: 'Enterprise Brand'
    },
    provider: {
      type: String,
      enum: ['slack', 'hubspot', 'wordpress'],
      required: true
    },
    triggerAction: {
      type: String,
      default: 'Approved'
    },
    status: {
      type: String,
      enum: ['Delivered', 'Simulated', 'Failed', 'Pending'],
      default: 'Pending'
    },
    attempts: {
      type: Number,
      default: 1
    },
    reviewerName: {
      type: String,
      default: 'Human Reviewer'
    },
    reviewerNotes: {
      type: String,
      default: ''
    },
    summaryData: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },
    responseSummary: {
      type: String,
      default: ''
    },
    dispatchedAt: {
      type: Date,
      default: Date.now
    }
  },
  {
    timestamps: true
  }
)

// Partial unique index guarantees concurrent approvals cannot deliver duplicates while allowing retries after Failed deliveries
WebhookEventSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['Pending', 'Delivered', 'Simulated'] } }
  }
)

export const WebhookEvent = mongoose.model('WebhookEvent', WebhookEventSchema)
