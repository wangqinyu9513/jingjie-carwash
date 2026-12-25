FROM python:3.11-slim

WORKDIR /app
RUN pip install --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple pymysql==1.1.1 cryptography==44.0.0

COPY backup.py .

CMD ["python3", "-u", "backup.py"]
