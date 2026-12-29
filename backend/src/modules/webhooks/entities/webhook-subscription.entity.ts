import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  OneToMany,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { WebhookLog } from './webhook-log.entity';

export enum WebhookEvent {
  CERTIFICATE_ISSUED = 'certificate.issued',
  CERTIFICATE_REVOKED = 'certificate.revoked',
  CERTIFICATE_VERIFIED = 'certificate.verified',
  CERTIFICATE_EXPIRED = 'certificate.expired',
  CERTIFICATE_FROZEN = 'certificate.frozen',
  CERTIFICATE_UNFROZEN = 'certificate.unfrozen',
  CERTIFICATE_TRANSFERRED = 'certificate.transferred',
  WEBHOOK_TEST = 'webhook.test',
}

@Entity('webhook_subscriptions')
export class WebhookSubscription {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /**
   * Despite the name, this is the id of the `users` row that owns the
   * subscription (the authenticated caller of POST /webhooks), not an
   * `issuers` (API-key tenant) row - every write site already populates it
   * from `@CurrentUser('id')`. The FK below matches that reality.
   */
  @Column()
  issuerId: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'issuerId' })
  issuer: User;

  @Column()
  url: string;

  @Column({
    type: 'enum',
    enum: WebhookEvent,
    array: true,
    default: [],
  })
  events: WebhookEvent[];

  /**
   * HMAC signing secret. Never expose after create (#719).
   * API responses use {@link sanitizeSubscription} which strips this field.
   */
  @Column()
  secret: string;

  /**
   * SHA-256 hash of the secret for storage integrity checks.
   * Not a substitute for the secret used in HMAC delivery.
   */
  @Column({ nullable: true })
  secretHash?: string;

  @Column({ default: true })
  isActive: boolean;

  @Column({ default: 0 })
  consecutiveFailures: number;

  @Column({ type: 'timestamptz', nullable: true })
  pausedAt?: Date | null;

  @Column({ type: 'text', nullable: true })
  pausedReason?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;

  @OneToMany(() => WebhookLog, (log) => log.subscription)
  logs: WebhookLog[];
}
