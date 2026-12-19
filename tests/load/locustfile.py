import io
import uuid
from locust import HttpUser, between, task


class DropLinkUser(HttpUser):
    """Simulates typical DropLink traffic: listing, uploading, downloading, and text sharing."""

    wait_time = between(0.2, 1.0)

    def on_start(self):
        self.uploaded_filenames: list[str] = []
        self.uploaded_batches: list[str] = []

    @task(4)
    def list_files(self):
        self.client.get("/files", name="GET /files")

    @task(2)
    def upload_and_download(self):
        payload = io.BytesIO(b"droplink-benchmark-payload-" * 128)
        key = str(uuid.uuid4())
        with self.client.post(
            "/upload",
            files=[("files", ("bench.txt", payload, "text/plain"))],
            headers={"Idempotency-Key": key},
            name="POST /upload",
            catch_response=True,
        ) as resp:
            if resp.status_code != 200:
                resp.failure(f"upload status {resp.status_code}")
                return
            items = resp.json().get("uploaded", [])
            if items:
                fname = items[0]["filename"]
                batch = items[0]["batch"]
                self.uploaded_filenames.append(fname)
                self.uploaded_batches.append(batch)

        if self.uploaded_filenames:
            target = self.uploaded_filenames[-1]
            self.client.get(f"/download/{target}", name="GET /download/{filename}")

    @task(1)
    def download_zip(self):
        if not self.uploaded_batches:
            return
        batch = self.uploaded_batches[-1]
        self.client.get(f"/download-zip/{batch}", name="GET /download-zip/{batch}")

    @task(2)
    def send_text(self):
        self.client.post(
            "/send-text",
            json={"text": "benchmark ping"},
            headers={"Idempotency-Key": str(uuid.uuid4())},
            name="POST /send-text",
        )

    @task(1)
    def health_and_metrics(self):
        self.client.get("/health/ready", name="GET /health/ready")
        self.client.get("/metrics", name="GET /metrics")
