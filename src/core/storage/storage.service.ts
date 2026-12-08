import { Injectable, OnModuleInit } from '@nestjs/common';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'stream';

import { ConfigService } from '@/core/config/config.service';

@Injectable()
export class StorageService implements OnModuleInit {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: ConfigService) {
    this.bucket = config.get('STORAGE_BUCKET');
    this.client = new S3Client({
      endpoint: config.get('STORAGE_ENDPOINT'),
      region: config.get('STORAGE_REGION'),
      forcePathStyle: config.get('STORAGE_FORCE_PATH_STYLE'),
      requestHandler: {
        connectionTimeout: config.get('STORAGE_CONNECT_TIMEOUT_MS'),
        requestTimeout: config.get('STORAGE_REQUEST_TIMEOUT_MS'),
        // requestTimeout only logs a warning unless this is set.
        throwOnRequestTimeout: true,
        socketTimeout: config.get('STORAGE_REQUEST_TIMEOUT_MS'),
      },
      credentials: {
        accessKeyId: config.get('STORAGE_ACCESS_KEY_ID'),
        secretAccessKey: config.get('STORAGE_SECRET_ACCESS_KEY'),
      },
    });
  }

  async onModuleInit() {
    const bucketExists = await this.client
      .send(new HeadBucketCommand({ Bucket: this.bucket }))
      .then(() => true)
      .catch(() => false);

    if (!bucketExists) {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async upload(
    key: string,
    body: Buffer | Readable,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async download(key: string): Promise<Readable> {
    const { Body } = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );

    return Body as Readable;
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  /** Lists every key under `prefix` (paginated). */
  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const object of page.Contents ?? []) {
        if (object.Key) keys.push(object.Key);
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  /** Deletes every object under `prefix`; returns how many were removed. */
  async deletePrefix(prefix: string): Promise<number> {
    const keys = await this.list(prefix);
    for (const key of keys) {
      await this.delete(key);
    }
    return keys.length;
  }

  async ping(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }
}
