import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Contract,
  TransactionBuilder,
  Networks,
  Keypair,
  Address,
  xdr,
  nativeToScVal,
  scValToNative,
  StrKey,
} from '@stellar/stellar-sdk';
import { LoggingService } from '../../../common/logging/logging.service';

export interface ContractDeploymentResult {
  contractId: string;
  transactionHash: string;
  successful: boolean;
}

export interface CertificateContractData {
  id: string;
  issuer: string;
  owner: string;
  status: string;
  metadataUri: string;
  issuedAt: number;
  expiresAt?: number;
}

export interface RawContractEvent {
  id: string;
  pagingToken: string;
  ledger: number;
  txHash: string;
  contractId: string;
  inSuccessfulContractCall: boolean;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

const FALLBACK_TRANSACTION_FEE_STROOPS = '100';

export interface MultisigRequest {
  id: string;
  issuer: string;
  recipient: string;
  metadata: string;
  proposer: string;
  approvals: string[];
  rejections: string[];
  createdAt: number;
  expiresAt: number;
  status: string;
}

@Injectable()
export class SorobanService implements OnModuleInit {
  private server: any;
  private networkPassphrase: string;
  private adminKeypair: Keypair;
  private issuerKeypair?: Keypair;
  private certificateContractId: string;
  private multisigContractId: string;
  private crlContractId: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly logger: LoggingService,
  ) {}

  onModuleInit() {
    this.initializeSoroban();
  }

  private initializeSoroban() {
    const rpcUrl = this.configService.get<string>('SOROBAN_RPC_URL');
    const network = this.configService.get<string>('STELLAR_NETWORK');
    const adminSecret = this.configService.get<string>('SOROBAN_ADMIN_SECRET');
    const issuerSecret = this.configService.get<string>(
      'STELLAR_ISSUER_SECRET_KEY',
    );
    this.certificateContractId =
      this.configService.get<string>('CERTIFICATE_CONTRACT_ID') || '';
    this.multisigContractId =
      this.configService.get<string>('MULTISIG_CONTRACT_ID') || '';
    this.crlContractId =
      this.configService.get<string>('CRL_CONTRACT_ID') || '';

    if (!rpcUrl || !network || !adminSecret) {
      this.logger.warn(
        'Soroban configuration missing. SorobanService may not function correctly.',
      );
      return;
    }

    this.server = new (require('@stellar/stellar-sdk').rpc.Server)(rpcUrl, {
      allowHttp: rpcUrl.includes('localhost'),
    });
    this.networkPassphrase =
      network === 'testnet' ? Networks.TESTNET : Networks.PUBLIC;

    try {
      this.adminKeypair = Keypair.fromSecret(adminSecret);
    } catch (e) {
      this.logger.error('Invalid Soroban Admin Secret Key provided.');
    }

    if (issuerSecret) {
      try {
        this.issuerKeypair = Keypair.fromSecret(issuerSecret);
      } catch (e) {
        this.logger.error('Invalid Stellar Issuer Secret Key provided.');
      }
    }

    this.logger.log(`SorobanService initialized on ${network}`);
  }

  /**
   * Deploy a new contract instance
   */
  async deployContract(wasmHash: string): Promise<ContractDeploymentResult> {
    let fee = FALLBACK_TRANSACTION_FEE_STROOPS;
    try {
      if (!this.adminKeypair) {
        throw new Error('Admin keypair not configured.');
      }

      const sourceAccount = await this.server.getAccount(
        this.adminKeypair.publicKey(),
      );

      const contract = new Contract(wasmHash);

      fee = await this.estimateTransactionFee();
      const transaction = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(
          (contract as any).deploy({
            wasmHash: Buffer.from(wasmHash, 'hex'),
          }),
        )
        .setTimeout(30)
        .build();

      transaction.sign(this.adminKeypair);

      const result = await this.server.sendTransaction(transaction);

      if (result.status !== 'PENDING') {
        throw new Error(`Transaction failed: ${result.status}`);
      }

      // Poll until the ledger confirms the transaction
      const txResponse = await this.pollTransaction(result.hash);

      if (txResponse.status !== 'SUCCESS') {
        throw new Error(`Transaction failed: ${txResponse.status}`);
      }

      const contractId =
        txResponse.returnValue?._value?._value?.toString('hex');

      return {
        contractId: contractId || '',
        transactionHash: result.hash,
        successful: true,
      };
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Contract deployment failed: ${message} (fee: ${fee} stroops)`,
      );
      return {
        contractId: '',
        transactionHash: '',
        successful: false,
      };
    }
  }

  /**
   * Initialize the certificate contract
   */
  async initializeCertificateContract(adminAddress: string): Promise<boolean> {
    let fee = FALLBACK_TRANSACTION_FEE_STROOPS;
    try {
      if (!this.certificateContractId) {
        throw new Error('Certificate contract ID not configured.');
      }

      const contract = new Contract(this.certificateContractId);
      const admin = Address.fromString(adminAddress);

      const sourceAccount = await this.server.getAccount(
        this.adminKeypair.publicKey(),
      );

      fee = await this.estimateTransactionFee();
      const transaction = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(contract.call('initialize', nativeToScVal(admin)))
        .setTimeout(30)
        .build();

      transaction.sign(this.adminKeypair);

      const result = await this.server.sendTransaction(transaction);

      if (result.status !== 'PENDING') {
        throw new Error(`Transaction failed: ${result.status}`);
      }

      // Poll until the ledger confirms the transaction
      const txResponse = await this.pollTransaction(result.hash);

      return txResponse.status === 'SUCCESS';
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Certificate contract initialization failed: ${message} (fee: ${fee} stroops)`,
      );
      return false;
    }
  }

  /**
   * Add an authorized issuer to the certificate contract
   */
  async addIssuer(issuerAddress: string): Promise<boolean> {
    let fee = FALLBACK_TRANSACTION_FEE_STROOPS;
    try {
      if (!this.certificateContractId) {
        throw new Error('Certificate contract ID not configured.');
      }

      const contract = new Contract(this.certificateContractId);
      const issuer = Address.fromString(issuerAddress);

      const sourceAccount = await this.server.getAccount(
        this.adminKeypair.publicKey(),
      );

      fee = await this.estimateTransactionFee();
      const transaction = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(contract.call('add_issuer', nativeToScVal(issuer)))
        .setTimeout(30)
        .build();

      transaction.sign(this.adminKeypair);

      const result = await this.server.sendTransaction(transaction);

      if (result.status !== 'PENDING') {
        throw new Error(`Transaction failed: ${result.status}`);
      }

      // Poll until the ledger confirms the transaction
      const txResponse = await this.pollTransaction(result.hash);

      return txResponse.status === 'SUCCESS';
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Add issuer failed: ${message} (fee: ${fee} stroops)`);
      return false;
    }
  }

  /**
   * Issue a certificate on-chain.
   *
   * @returns the Soroban transaction hash once the ledger confirms the
   *   transaction with `SUCCESS`, or `null` when issuance failed. Callers must
   *   treat `null` as a failure and must not record a transaction hash.
   */
  async issueCertificate(
    id: string,
    issuerAddress: string,
    ownerAddress: string,
    metadataUri: string,
    expiresAt?: number,
  ): Promise<string | null> {
    let fee = FALLBACK_TRANSACTION_FEE_STROOPS;
    try {
      if (!this.certificateContractId) {
        throw new Error('Certificate contract ID not configured.');
      }

      const contract = new Contract(this.certificateContractId);
      const issuer = Address.fromString(issuerAddress);
      const owner = Address.fromString(ownerAddress);

      const issuerKeypair = this.getIssuerKeypair(issuerAddress);
      const sourceAccount = await this.server.getAccount(
        issuerKeypair.publicKey(),
      );

      const args = [
        nativeToScVal(id),
        nativeToScVal(issuer),
        nativeToScVal(owner),
        nativeToScVal(metadataUri),
        expiresAt ? nativeToScVal(expiresAt) : nativeToScVal(null),
      ];

      fee = await this.estimateTransactionFee();
      const transaction = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(contract.call('issue_certificate', ...args))
        .setTimeout(30)
        .build();

      transaction.sign(issuerKeypair);

      const result = await this.server.sendTransaction(transaction);

      if (result.status !== 'PENDING') {
        throw new Error(`Transaction failed: ${result.status}`);
      }

      // Poll until the ledger confirms the transaction
      const txResponse = await this.pollTransaction(result.hash);

      if (txResponse.status !== 'SUCCESS') {
        this.logger.error(
          `Certificate issuance transaction ${result.hash} ended with status ${txResponse.status}`,
        );
        return null;
      }

      return result.hash;
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Certificate issuance failed: ${message} (fee: ${fee} stroops)`,
      );
      return null;
    }
  }

  /**
   * Revoke a certificate on-chain
   */
  async revokeCertificate(
    id: string,
    issuerAddress: string,
    reason: string,
  ): Promise<boolean> {
    let fee = FALLBACK_TRANSACTION_FEE_STROOPS;
    try {
      if (!this.certificateContractId) {
        throw new Error('Certificate contract ID not configured.');
      }

      const contract = new Contract(this.certificateContractId);

      const issuerKeypair = this.getIssuerKeypair(issuerAddress);
      const sourceAccount = await this.server.getAccount(
        issuerKeypair.publicKey(),
      );

      const args = [nativeToScVal(id), nativeToScVal(reason)];

      fee = await this.estimateTransactionFee();
      const transaction = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(contract.call('revoke_certificate', ...args))
        .setTimeout(30)
        .build();

      transaction.sign(issuerKeypair);

      const result = await this.server.sendTransaction(transaction);

      if (result.status !== 'PENDING') {
        throw new Error(`Transaction failed: ${result.status}`);
      }

      // Poll until the ledger confirms the transaction
      const txResponse = await this.pollTransaction(result.hash);

      return txResponse.status === 'SUCCESS';
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Certificate revocation failed: ${message} (fee: ${fee} stroops)`,
      );
      return false;
    }
  }

  /**
   * Get certificate data from the contract
   */
  async getCertificate(id: string): Promise<CertificateContractData | null> {
    let fee = FALLBACK_TRANSACTION_FEE_STROOPS;
    try {
      if (!this.certificateContractId) {
        throw new Error('Certificate contract ID not configured.');
      }

      const contract = new Contract(this.certificateContractId);

      const sourceAccount = await this.server.getAccount(
        this.adminKeypair.publicKey(),
      );

      fee = await this.estimateTransactionFee();
      const transaction = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(contract.call('get_certificate', nativeToScVal(id)))
        .setTimeout(30)
        .build();

      transaction.sign(this.adminKeypair);

      const result = await this.server.sendTransaction(transaction);

      if (result.status !== 'PENDING') {
        throw new Error(`Transaction failed: ${result.status}`);
      }

      // Poll until the ledger confirms the transaction
      const txResponse = await this.pollTransaction(result.hash);

      if (txResponse.status !== 'SUCCESS' || !txResponse.returnValue) {
        return null;
      }

      const certificateData = scValToNative(txResponse.returnValue);

      return {
        id: certificateData.id,
        issuer: certificateData.issuer.toString(),
        owner: certificateData.owner.toString(),
        status: certificateData.status,
        metadataUri: certificateData.metadata_uri,
        issuedAt: certificateData.issued_at,
        expiresAt: certificateData.expires_at,
      };
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Get certificate failed: ${message} (fee: ${fee} stroops)`,
      );
      return null;
    }
  }

  /**
   * Initialize multisig configuration for an issuer
   */
  async initMultisigConfig(
    issuerAddress: string,
    threshold: number,
    signers: string[],
    maxSigners: number,
  ): Promise<boolean> {
    let fee = FALLBACK_TRANSACTION_FEE_STROOPS;
    try {
      if (!this.multisigContractId) {
        throw new Error('Multisig contract ID not configured.');
      }

      const contract = new Contract(this.multisigContractId);
      const issuer = Address.fromString(issuerAddress);
      const admin = Address.fromString(this.adminKeypair.publicKey());
      const signerAddresses = signers.map((s) => Address.fromString(s));

      const sourceAccount = await this.server.getAccount(
        this.adminKeypair.publicKey(),
      );

      const args = [
        nativeToScVal(issuer),
        nativeToScVal(threshold),
        nativeToScVal(signerAddresses),
        nativeToScVal(maxSigners),
        nativeToScVal(admin),
      ];

      fee = await this.estimateTransactionFee();
      const transaction = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(contract.call('init_multisig_config', ...args))
        .setTimeout(30)
        .build();

      transaction.sign(this.adminKeypair);

      const result = await this.server.sendTransaction(transaction);

      if (result.status !== 'PENDING') {
        throw new Error(`Transaction failed: ${result.status}`);
      }

      // Poll until the ledger confirms the transaction
      const txResponse = await this.pollTransaction(result.hash);

      return txResponse.status === 'SUCCESS';
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Multisig config initialization failed: ${message} (fee: ${fee} stroops)`,
      );
      return false;
    }
  }

  /**
   * Estimate a competitive inclusion fee for a Soroban transaction from the
   * RPC fee-stats endpoint. Prefers the Soroban inclusion-fee distribution
   * (p95) so transactions still land during fee surges, then falls back
   * through lower percentiles and finally the 100-stroop network minimum.
   */
  async estimateTransactionFee(): Promise<string> {
    try {
      const feeStats = await this.server.getFeeStats();
      const sorobanFee = feeStats?.sorobanInclusionFee;
      const standardFee = feeStats?.inclusionFee;
      const candidate =
        sorobanFee?.p95 ??
        sorobanFee?.p90 ??
        sorobanFee?.p99 ??
        sorobanFee?.max ??
        sorobanFee?.p50 ??
        sorobanFee?.mode ??
        sorobanFee?.min ??
        standardFee?.p95 ??
        standardFee?.p90 ??
        standardFee?.p99 ??
        standardFee?.max ??
        standardFee?.p50 ??
        standardFee?.mode ??
        standardFee?.min;
      const numericFee = Number(candidate);
      if (Number.isFinite(numericFee) && numericFee > 0) {
        return Math.max(
          Math.ceil(numericFee),
          Number(FALLBACK_TRANSACTION_FEE_STROOPS),
        ).toString();
      }
      this.logger.warn(
        `Soroban fee stats returned no usable inclusion fee; using fallback ${FALLBACK_TRANSACTION_FEE_STROOPS} stroops.`,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to estimate Soroban transaction fee; using fallback ${FALLBACK_TRANSACTION_FEE_STROOPS} stroops: ${message}`,
      );
    }
    return FALLBACK_TRANSACTION_FEE_STROOPS;
  }

  /**
   * Resolve the signing keypair for an issuer. Certificate transactions are
   * signed only by the configured issuer key, and only when it controls the
   * requested issuer address — never by falling back to the admin key.
   */
  private getIssuerKeypair(issuerAddress: string): Keypair {
    if (!this.issuerKeypair) {
      throw new Error(
        'Issuer signing key is not configured (set STELLAR_ISSUER_SECRET_KEY).',
      );
    }
    if (this.issuerKeypair.publicKey() !== issuerAddress) {
      throw new Error(
        `Configured issuer signing key does not match issuer address ${issuerAddress}.`,
      );
    }
    return this.issuerKeypair;
  }

  /**
   * Poll getTransaction until the transaction leaves the NOT_FOUND / PENDING
   * state, or until the retry limit is exhausted.
   *
   * Soroban transactions are processed asynchronously: a PENDING status from
   * sendTransaction only means the node accepted the submission — the ledger
   * may not have closed yet.  Calling getTransaction immediately after
   * sendTransaction therefore returns NOT_FOUND or PENDING for valid
   * transactions, making a single-shot check unreliable.
   *
   * @param hash       Transaction hash returned by sendTransaction.
   * @param maxRetries Maximum number of polling attempts (default 10).
   * @param delayMs    Milliseconds to wait between attempts (default 1 000).
   * @returns          The final transaction response once it settles.
   * @throws           If the transaction does not settle within the retry
   *                   window or if the node returns an unexpected status.
   */
  private async pollTransaction(
    hash: string,
    maxRetries = 10,
    delayMs = 1000,
  ): Promise<any> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const txResponse = await this.server.getTransaction(hash);

      // SUCCESS or FAILED are terminal states — stop polling.
      if (txResponse.status === 'SUCCESS' || txResponse.status === 'FAILED') {
        return txResponse;
      }

      // NOT_FOUND means the ledger hasn't closed yet; PENDING is the same.
      // Any other unexpected status should surface as an error immediately.
      if (
        txResponse.status !== 'NOT_FOUND' &&
        txResponse.status !== 'PENDING'
      ) {
        throw new Error(
          `Unexpected transaction status on attempt ${attempt}: ${txResponse.status}`,
        );
      }

      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw new Error(
      `Transaction ${hash} did not settle after ${maxRetries} polling attempts`,
    );
  }

  /**
   * IDs of the contracts whose events the backend mirrors into the database.
   */
  getEventContractIds(): string[] {
    return [this.certificateContractId, this.crlContractId].filter(
      (id): id is string => !!id,
    );
  }

  /** Sequence of the newest ledger the RPC node has closed. */
  async getLatestLedgerSequence(): Promise<number> {
    const latest = await this.server.getLatestLedger();
    return latest.sequence;
  }

  /**
   * Fetch one page of contract events via the RPC `getEvents` method.
   *
   * Pass `cursor` to resume after a previously returned page; `startLedger` is
   * only used when there is no cursor (the RPC rejects both together).
   */
  async getContractEvents(params: {
    cursor?: string;
    startLedger?: number;
    limit?: number;
  }): Promise<{
    events: RawContractEvent[];
    cursor?: string;
    latestLedger: number;
  }> {
    const contractIds = this.getEventContractIds();
    const request: Record<string, unknown> = {
      filters: [{ type: 'contract', contractIds }],
      limit: params.limit ?? 100,
    };
    if (params.cursor) {
      request.cursor = params.cursor;
    } else {
      request.startLedger = params.startLedger;
    }

    const response = await this.server.getEvents(request);
    return {
      events: (response.events ?? []).map((e: any): RawContractEvent => ({
        id: e.id,
        pagingToken: e.pagingToken ?? e.id,
        ledger: e.ledger,
        txHash: e.txHash,
        contractId: e.contractId ? String(e.contractId) : '',
        inSuccessfulContractCall: e.inSuccessfulContractCall !== false,
        topic: (e.topic ?? []).map((t: any) =>
          typeof t === 'string' ? xdr.ScVal.fromXDR(t, 'base64') : t,
        ),
        value:
          typeof e.value === 'string'
            ? xdr.ScVal.fromXDR(e.value, 'base64')
            : e.value,
      })),
      cursor: response.cursor,
      latestLedger: response.latestLedger,
    };
  }

  /**
   * Check if Soroban service is properly configured
   */
  isConfigured(): boolean {
    return !!(this.server && this.adminKeypair && this.certificateContractId);
  }
}
