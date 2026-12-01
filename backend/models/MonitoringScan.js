import mongoose from 'mongoose'

const MonitoringScanSchema = new mongoose.Schema(
  {
    brandProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BrandProfile',
      index: true,
      required: false
    },
    assetName: {
      type: String,
      required: true,
      trim: true
    },
    channel: {
      type: String,
      enum: ['Website Landing Page', 'Instagram Ads', 'LinkedIn Post', 'Email Campaign', 'Display Ad Banner', 'PDF Whitepaper'],
      required: true
    },
    urlOrIdentifier: {
      type: String,
      default: ''
    },
    brandProfileName: {
      type: String,
      default: 'Enterprise Brand'
    },
    complianceScore: {
      type: Number,
      default: null
    },
    issuesDetected: {
      type: Number,
      default: 0
    },
    status: {
      type: String,
      enum: ['Pending Scan', 'Audit Complete', 'Issues Found', 'Scan Unavailable', 'Compliant', 'Warning', 'Flagged Violation', 'Scanning'],
      default: 'Pending Scan'
    },
    lastScannedAt: {
      type: Date,
      default: Date.now
    },
    details: {
      type: String,
      default: 'Monitoring record queued without auditable content snapshot.'
    }
  },
  {
    timestamps: true
  }
)

export const MonitoringScan = mongoose.model('MonitoringScan', MonitoringScanSchema)
