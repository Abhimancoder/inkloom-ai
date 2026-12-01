import mongoose from 'mongoose'

// ================================================================
// INKLOOM AI — INTEGRATION CONFIGURATION MODEL (BRAND-SCOPED)
// ================================================================
// Stores connector configuration metadata scoped per BrandProfile (or global null for Admin defaults).
// Secrets are never returned to public client requests.

const IntegrationConfigSchema = new mongoose.Schema(
  {
    brandProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BrandProfile',
      default: null,
      index: true
    },
    provider: {
      type: String,
      enum: ['slack', 'hubspot', 'wordpress'],
      required: true
    },
    displayName: {
      type: String,
      required: true
    },
    enabled: {
      type: Boolean,
      default: true
    },
    mode: {
      type: String,
      enum: ['live', 'simulation'],
      default: 'simulation'
    },
    status: {
      type: String,
      enum: ['Connected', 'Test Mode', 'Not Configured', 'Error'],
      default: 'Test Mode'
    },
    webhookUrl: {
      type: String,
      default: ''
    },
    targetChannelOrEndpoint: {
      type: String,
      default: '#brand-governance-alerts'
    },
    publishAsDraftOnly: {
      type: Boolean,
      default: true
    },
    lastDispatchedAt: {
      type: Date,
      default: null
    },
    lastStatusMessage: {
      type: String,
      default: 'Ready for human approval events'
    }
  },
  {
    timestamps: true
  }
)

IntegrationConfigSchema.index({ provider: 1, brandProfileId: 1 }, { unique: true })

export const IntegrationConfig = mongoose.model('IntegrationConfig', IntegrationConfigSchema)
