import mongoose from 'mongoose'

const ReviewDecisionSchema = new mongoose.Schema(
  {
    brandProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BrandProfile',
      index: true,
      required: false
    },
    checkId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ContentCheck',
      required: true
    },
    decision: {
      type: String,
      enum: ['Approved', 'Changes Requested', 'Dismissed'],
      required: true
    },
    reviewerName: {
      type: String,
      default: 'Human Approver'
    },
    reviewerRole: {
      type: String,
      enum: ['Brand Manager', 'Marketing Team', 'Compliance Officer', 'Legal Team', 'Brand Team'],
      default: 'Brand Team'
    },
    reviewerNotes: {
      type: String,
      default: ''
    },
    decidedAt: {
      type: Date,
      default: Date.now
    }
  },
  {
    timestamps: true
  }
)

ReviewDecisionSchema.index({ brandProfileId: 1, decidedAt: -1 })
ReviewDecisionSchema.index({ checkId: 1, decidedAt: -1 })

export const ReviewDecision = mongoose.model('ReviewDecision', ReviewDecisionSchema)
