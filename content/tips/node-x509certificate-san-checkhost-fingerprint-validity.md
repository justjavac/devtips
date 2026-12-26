---
title: Node X509Certificate SAN、主机匹配与指纹实测
slug: node-x509certificate-san-checkhost-fingerprint-validity
summary: 离线实测 X509Certificate 域名匹配、EKU 陷阱、指纹与私钥配对
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-17'
publishedAt: '2026-09-17'
tags:
- nodejs
- crypto
- x509
- certificate
---

本文把离线生成的测试证书和配套测试私钥以字符串常量直接内嵌进代码，在 Node.js v26.13.1 上纯内存实测 `X509Certificate` 的序列化、SAN 解析、`checkHost` 与 `checkIP` 分工、指纹与有效期、EKU 命名陷阱，以及验签、签发和私钥配对三件套。

这个 API 在证书体检和内网部署前检查里很实用：不联网、不起 TLS 服务、不改系统证书库。但返回值设计容易写错，最典型的是 `checkHost` 匹配成功返回非空字符串而非布尔 `true`，失败返回 `undefined` 而非 `false`。通配符命中时返回的还是匹配上的通配规则字符串，不是输入主机名。因此写严格相等判断会把所有匹配误判成失败，用真值或类型判断才对。

另一个高频坑是属性命名：`keyUsage` 返回的根本不是 KeyUsage 位掩码，而是扩展密钥用途 EKU 的 OID 数组。只配了 KeyUsage 扩展的根 CA 读它是 `undefined`，配了服务端和客户端认证 EKU 的叶子证书才返回两个 OID。`subjectAltName` 是扁平字符串，IP 前缀写作 `IP Address:` 中间带空格；无 SAN 时它是 `undefined`，只有这时 `checkHost` 才回退匹配 CN，有 SAN 时 CN 被忽略。

签名验证、签发关系和私钥配对也要分清边界：`verify` 只证明签名与给定公钥密码学匹配，不查系统根信任、吊销，也不自动检查当前时间有效期；`checkIssued` 判断前者是否由参数证书签发；`checkPrivateKey` 严格收私钥 `KeyObject`，直接传匹配的 PEM 私钥字符串反而抛参数类型错误。本文代码全部内嵌离线自生成测试数据，不读外部文件，拷走即可直接运行。

## 操作与核心参数

下面这段 Node.js `.mjs` 代码内嵌了测试证书 PEM 与测试私钥字符串，保存即可离线运行。依次演示序列号、天数与 CA 标志，SAN 原文，`checkHost` 字符串返回与通配模式，`checkIP` 与 `checkHost` 分工，CA 验签、`checkIssued` 方向、私钥配对布尔结果，以及非 IP 输入抛出的错误码捕获。

```javascript
const SELF_PEM = "-----BEGIN CERTIFICATE-----\nMIIDfDCCAmSgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADA2MRwwGgYDVQQDDBNh\ncHAuZGV2dGVzdC5pbnZhbGlkMRYwFAYDVQQKDA1EZXZUaXBzIFByb2JlMB4XDTI2\nMTIyNjA4MDM0NVoXDTM2MTIyMzA4MDM0NVowNjEcMBoGA1UEAwwTYXBwLmRldnRl\nc3QuaW52YWxpZDEWMBQGA1UECgwNRGV2VGlwcyBQcm9iZTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAKpH2vBRj1PfnEa0zmCAnPMCNvsK6/FirvRO88Ij\nb95zARpKNddx8+p3tUBSIf9MgibvcaWKhOMUV6YLD9WeXs6/d2TjPXtN5e2VYFAd\nKjFEN/d5bA9kgBdUdmTFp5e6lt2i2F51fpP8YCg8Ejzne/OQX2ubY47+PaF2oG2u\nfJTkRmy/nCoZiCOUIc80hhO0yn87Oe4PaoUrokU4B1575kS0zuJu6pza0wJqa+ST\nsh5JkL4w4OQellUHU1dx3OXnFtyAl7pgaErmj0HSQ1c3hpLzFYFurSgQvn3ZQt3K\nY/QX6Hbsx1E5ktLfIyd0ZDK80sqkyEJt70XjWu+1VhVEMC8CAwEAAaOBkTCBjjAd\nBgNVHQ4EFgQUkXZ6HLN0CQLUKvmhBd7hnTAxFkowHwYDVR0jBBgwFoAUkXZ6HLN0\nCQLUKvmhBd7hnTAxFkowDwYDVR0TAQH/BAUwAwEB/zA7BgNVHREENDAyghNhcHAu\nZGV2dGVzdC5pbnZhbGlkghUqLnN1Yi5kZXZ0ZXN0LmludmFsaWSHBH8AAAEwDQYJ\nKoZIhvcNAQELBQADggEBAD5g/vyEqE9x69ITbneL0WCNpmFdKaZaOzl83FYKgs35\nWduAX8gjjO4eOwL/UpySImzzvRrR8HO56GM4MafZAOJqIo8T0gl3XSsVLuXDCqc5\noE4DMNXb11oTQD3M9lROIc27XM5DUaXXSdfmUOQf/Wnz58T+i20ljhRLUHgJBOnx\nNG05nNr3rv0NX0c2dlzToUM26UnRG7irg3eqZIHVrYciAj6V1+6l1m1bVu2UZWQV\nNr0h4Ke8n7omXGcIs6Lpz8r/bWPgI2ogch0pnDuYS95Ne7zQkYxcX+b+PA5ZuaYi\nS+lPSyrrLUfnjTj5LBQL32ahZaLV8/GRlz+QWFlX2RM=\n-----END CERTIFICATE-----\n";
const SELF_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCqR9rwUY9T35xG\ntM5ggJzzAjb7CuvxYq70TvPCI2/ecwEaSjXXcfPqd7VAUiH/TIIm73GlioTjFFem\nCw/Vnl7Ov3dk4z17TeXtlWBQHSoxRDf3eWwPZIAXVHZkxaeXupbdothedX6T/GAo\nPBI853vzkF9rm2OO/j2hdqBtrnyU5EZsv5wqGYgjlCHPNIYTtMp/OznuD2qFK6JF\nOAdee+ZEtM7ibuqc2tMCamvkk7IeSZC+MODkHpZVB1NXcdzl5xbcgJe6YGhK5o9B\n0kNXN4aS8xWBbq0oEL592ULdymP0F+h27MdROZLS3yMndGQyvNLKpMhCbe9F41rv\ntVYVRDAvAgMBAAECggEABqJYtqw2zVRqSPGaaMrEp/hvc/BvqNk+FRP5De3w2dXZ\nNnurBVh8jFIFpG/kFdzr5TXG/mVwhU2xly0vJ2oi1M3uNOa1lSw/x7XeKWuOzUSU\neaEoGKFtwXrvnJV8JhPa9N+iARbKy7E1fdvOn24qt3Pp2SNrXugri92MpTlQbpc1\n3kZQIyUfqiUpHWNh7Iyzvw9ncqDX62bx9DgWNXC+CCXNmYK822gkHZB4SfQIOih3\nDk0ENQ96JIQLO+xzU1zKqfzMNAF1lNziOLJpnos2qB9tLxJO6Lpmh081hiMq6N8c\nMcadnPIqV8tIcKH4bb6RhPWQfU9YjuPEmja/ikOnAQKBgQDmUJsgsvp6MgoTP27N\nMu+xCs+2FpiSEHsoWhb72B7btx9SwDL6N75ZOUitE7YOv8yG2zYLoFq5TMNr6ibT\nw1gtYCfJnpNo09iXrNlI6fhdxGH0J0RNxfpPopG0bh2HwnTnbXGnJtfs9AW6O0N9\npDWMZuQ0DN8+kIzaa385Jj7jIQKBgQC9RUxYS2orSwXrjIOeandEY+28lhCXVA0d\nfqR6U82nZ+b9NIPBhm54aVtxkom8Jd8sO5p28dmZhhuOqmrLICPluzss8R+WbQx0\namX2uLF4afaY4V5PTedzoZ9NMsfkemyfXFldkb1KgNeDzRGle4M0Y9gYZjvjSH0N\nnnphz9H5TwKBgFUqNVLQHAMXgdZAPI6waSXEY65niJ9qbMAtIBacgjyo6HJHFBKm\njkKcBh3KDiZCEjVD1iZSc3nVwuWivhzMPUz6I3xQoR3ASHU9u1NVATxbJAWOh5li\nvf64lLxtg4nyBByXwdEXcfzy9zM4Ouq4z/xNB9GfeOW/ufYCjhbp55NBAoGAb7yT\nf6S1/u0Bh7eilElCM+vSk/z7unryazEypM0IogXjBiSUjBFy8j8wrvHVwm+ROynM\n3N+WmN3lMupEtbo5tww7uSJ4hXPHYIrXuzn5+56C6GpUJPlW5JrL0uVhwO7NZZ89\nWtIJMAy0LqlH+6vZH3q6Pl1MibdnrDyc/1WTHl0CgYADaZM5B40nDZgeFeJ/sKrQ\nWXbUXnnZ9zGqlIatWwU4InTFynfWpzglYZUib16+qHrLLRGjPNhLjrp3q7TRZoHu\n4NfJmbpVn1EfLBZsAI+Qzyrs0/LCJ6cH9MVWx1aK2MIWESgg3ul9xjF8b34pqfL5\n6JfDSShb/ueJ4Yjx9pTLxA==\n-----END PRIVATE KEY-----\n";
const CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIDHTCCAgWgAwIBAgICIAEwDQYJKoZIhvcNAQELBQAwHzEdMBsGA1UEAwwURGV2\nVGlwcyBUZXN0IFJvb3QgQ0EwHhcNMjYxMjI2MDgxMjMwWhcNMzYxMjIzMDgxMjMw\nWjAfMR0wGwYDVQQDDBREZXZUaXBzIFRlc3QgUm9vdCBDQTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAIz7GIiZLOji+UchsRi7Jp29/hsWSoxGtD30SB8d\n8/PhxSYirzWC7yL6+jFIw1Va/LY9JLfriLBaNLHUdRZbhn8r7MJQKs+vktmp+PRd\nA2Wqx8ZM5Zo+HN22YBRbBwFB0O30vV2jVDNNrqsSbXNWyd5jBCkXdId7daB5F+ZH\nkxIxFwC+FwimVkGMHnWzGqY1fm/bT6Lsg9+Bd7wmE/mzFk1FsMvjAiLCaJyPXVnu\n/uiR0VkcR5awb7Q4N1J+T+j2pOC0gXlRnX0CESTFJrQIHEYbFeqt8P2BgMgnfLft\nP61fPykG8J7gnvwsA6YZA72C1UvZ3XfqmabihhUv3BIS4VkCAwEAAaNjMGEwHQYD\nVR0OBBYEFPeFHxZ9HA0ShLuJGdRwZM2MJXhiMB8GA1UdIwQYMBaAFPeFHxZ9HA0S\nhLuJGdRwZM2MJXhiMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMA0G\nCSqGSIb3DQEBCwUAA4IBAQCDn4ANFIibMnUqD4J9exVDcFakiA2hp2eDpsG0wJEJ\nKGfNnsBSTl/eQKHvFfyWNgPheqedf8El2ms23mF9I4uMdOXObWHnvD3foZe5lTgJ\nxs/Ulvlc/uqYAFBFwtuUaV4vQ+4J4XBw/7V36NCOop3TSZAVpGHU9DY2gC2bp1j0\nBx2nKXc1Dc1dAL8MCWqqFxshxIJdSiGtQaad+fFJpq7f6hJgmuawoz85szi+43tM\ncYpKU2PBX3g9nevh+GxZDZMwVgtWsxB4iUwrHLYiUBS/jW8UwD603CWTxVQ50K5R\nZFpzkQcc/hu30OIfckjtI/hEKPdTq7sp10bYUl7AfgYm\n-----END CERTIFICATE-----\n";
const CA_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCM+xiImSzo4vlH\nIbEYuyadvf4bFkqMRrQ99EgfHfPz4cUmIq81gu8i+voxSMNVWvy2PSS364iwWjSx\n1HUWW4Z/K+zCUCrPr5LZqfj0XQNlqsfGTOWaPhzdtmAUWwcBQdDt9L1do1QzTa6r\nEm1zVsneYwQpF3SHe3WgeRfmR5MSMRcAvhcIplZBjB51sxqmNX5v20+i7IPfgXe8\nJhP5sxZNRbDL4wIiwmicj11Z7v7okdFZHEeWsG+0ODdSfk/o9qTgtIF5UZ19AhEk\nxSa0CBxGGxXqrfD9gYDIJ3y37T+tXz8pBvCe4J78LAOmGQO9gtVL2d136pmm4oYV\nL9wSEuFZAgMBAAECggEAPEInHlu6YmCBg/HWrGdx/gJzVkiU3Jhr+f8rxIEdAKUD\ni2VP1mN8q0rzHZWoSBd35L0FsMcvyZEE7O2OjlvYhQrVS8jQQ60b64VHL8uB5Da2\n5P+BNAhQdkO5lXnC6Lqk/tCZECj7mGIfwmdB+QajijZwVM/9stsGT+zyVi9JoYBP\njt3TsBlZOPHeDk6alSEEZUn0XPijXFws1m5SIiKVQLHAqllnZYOXLhf9Y5/CCvu3\n77q86rIthGcOqHfBfBqB85F+ONHPikoXrevmJbP7js87iMVRCbWqrnSzXmu4/uV6\nxLNnRQ1Bqo8eO+PVFXxqJBTnyNeaWv0MBpIKEPTEMQKBgQDCU9DQFkQf7G7CeWG/\naXi2Zyhl6+0iEp2Ge9twKSQ+FgPcNJairJterd0K6TANGg51yJdJpo4Hcyb3k238\njUwhXfslnfSR9VeLG67UmUHB+TPtsf+C2dfJtWpPPzNI0i8oytU+bIVWfMXij9DH\nI90NVNiChABsdJLYlHTVdqqBwwKBgQC5uR+zY+E7Px3On3XLWzEpNvT9nGmS0AB7\nQwp6uMpKNAyhHpvdoBdZm8uySwvhE146FaGSmOJSswGl9ely8Yt1hwGTnq47asWq\noLAS2TX7hbi/FkZNilwj5glz7C2Fuo63DBHt7LaJwFny7Rn8GpDpQzuW/3jTEBm6\n/tQ+U8TiswKBgDyInXBkrz3+iZYc950HvumbAtOVBZ5qjBV7eaTbvAV3GCa9Xvs3\np4J7yHKAp049gqmgHbh8oJujfEz86PMWFNQEEZrrNGdPNMEJk5F4WCqTdWCi5QQe\n1gBoecBL4K7bgoNDg9/ZMEP7xCzKPe/6tP5VIsitU/B089VxkV95gq2/AoGAUsqa\nvh51RjMBt51QJoIVbTkJh5DVY1QEEu602jZMPz3qr1x0wRxfrFuON4HK3uACbkQ8\nTZyHr7QKtQ/lrI7Oy2qOol7nbqdPTJvrQcvAi8p1rAFi/6gBISOn7RxIwseCXUkt\nKPIQAWJU9r0Ji1/QX5vQEaT7GKOhxMFanho7t48CgYALsCr6+9dZGOINfpYeZ/E1\nYFwRAXzPBHHTMaIUswQhrVq0mmgM7qvPbwJV6T4OwC/GIkfc02Pl03antx8pOxc8\nVVAfNFuPfxu2bUmY0mQpVZMd8S1w8JV4Fz0rBInVK9KiBk4R4jXwF1LjTFNz5ym5\naDsKZH3nOjyzGDBeIlwQcg==\n-----END PRIVATE KEY-----\n";
const LEAF_PEM = "-----BEGIN CERTIFICATE-----\nMIIDXDCCAkSgAwIBAgICIiIwDQYJKoZIhvcNAQELBQAwHzEdMBsGA1UEAwwURGV2\nVGlwcyBUZXN0IFJvb3QgQ0EwHhcNMjYxMjI2MDgxMjMxWhcNMjkwOTIxMDgxMjMx\nWjAZMRcwFQYDVQQDDA5sZWFmLm15Y2EudGVzdDCCASIwDQYJKoZIhvcNAQEBBQAD\nggEPADCCAQoCggEBAMkiVmYmygGyrl4yUB04ZLAnxU277byy9P5s4e4g10UbrEAb\nmXncA6ssz3tklEcpiWVseJwnm6uRnoEKa+YMQ9sjst1PtDchvbpCk8AS4x7JtIwD\nsQyVlV6359vn/tPJWoqmd0kEgXYY42xl5SfzI7adpl5yLy95mGHwLWPuBj3dpRc6\n5wEnhA/Tp29RerCPM/XxjeOa8IpdKWBlDe831ZZcSoJiqOQtiFULRV5ssXvYiwtN\nX/HIvmb41GGd6iEKaEhBMJS23AOIViz5Sv5yqt2cnUSDvs0QZa9WpSrWe1BKVtH9\na/YoZqGY9WRurJK5HnqzI/xSVBi4du5z0N88hXkCAwEAAaOBpzCBpDAMBgNVHRMB\nAf8EAjAAMCgGA1UdEQQhMB+CDmxlYWYubXljYS50ZXN0gg1hcHAubXljYS50ZXN0\nMB0GA1UdJQQWMBQGCCsGAQUFBwMBBggrBgEFBQcDAjALBgNVHQ8EBAMCBaAwHQYD\nVR0OBBYEFLaEupT4YFFbHzN1nkY/icwXSWtKMB8GA1UdIwQYMBaAFPeFHxZ9HA0S\nhLuJGdRwZM2MJXhiMA0GCSqGSIb3DQEBCwUAA4IBAQBXScdm9GAkSQZDluH/kkRC\ntI1WUN1ayZ8JG/trf1bas8WUiAfcTzzeM0N/EfLjXA7um+8rhu+g4wMczy38tEtq\nSgRC60mWW9wBGPc6t4RqIqvoL4ywiAsiM+TxtiAFdy4TcEMWq24boHIV2BRKCY+w\n8o10KI6SyEnilXmSkGCeAAYMauoLDYWQJ7/S+8LEpx/iRRgXhngCAoofsGD7n8Fh\nAKCMRu+IMoqR7D3n+SQwXsd3y1OqsewK7AJ+eX+alax0tk54dAOOMLqzrz7r4lAz\nrLRFh1hvdGEgiELPl/VF3DDpMHzPVQ4mLQpkl3Z1It/HPq6Z8WW8NlMnkvz/SRmW\n-----END CERTIFICATE-----\n";
const LEAF_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDJIlZmJsoBsq5e\nMlAdOGSwJ8VNu+28svT+bOHuINdFG6xAG5l53AOrLM97ZJRHKYllbHicJ5urkZ6B\nCmvmDEPbI7LdT7Q3Ib26QpPAEuMeybSMA7EMlZVet+fb5/7TyVqKpndJBIF2GONs\nZeUn8yO2naZeci8veZhh8C1j7gY93aUXOucBJ4QP06dvUXqwjzP18Y3jmvCKXSlg\nZQ3vN9WWXEqCYqjkLYhVC0VebLF72IsLTV/xyL5m+NRhneohCmhIQTCUttwDiFYs\n+Ur+cqrdnJ1Eg77NEGWvVqUq1ntQSlbR/Wv2KGahmPVkbqySuR56syP8UlQYuHbu\nc9DfPIV5AgMBAAECggEAJ3HM+N6NijS0/nMmg/x9vpAmIP8EehesdUL8MduN7Bcn\nujDPcfcEXyr8C6pna+dI8zOJGbKo1EZMC+lzzJtGKXFAUCej45YB48fPuwDZOr36\n4uSMcbfaIce2OEmwj28zCvLnfNHd47+wxh7biHCl5dfX+ziwaUKS8E4OUMUqwzHd\nxGyTfdIfzTtHocuMlpAsOlehODRs0OP0FNh36mpzF/o/T7/k0o8TKRkUuiAFnqKq\nYD3f86hICwfbeKpw7/KO90UFIRMeZxprPqx+fky0rOIq0vGu6gJXNCS9hNTjHM1x\nOaqtMc2JZmLZpuqb93s13XOvbXU5Yet5LTgTAseHgwKBgQDz/5Kqx13iMPeqwqT4\nkt+XlWDxQu2jYt4U9mf31Z/th+0VQJLtLpFmkSX8GbphOSTJaPSFgdIWVpSLYhL1\nU0LEkc8Mzpx87YMZkFcDxTL/L/SHhbPj1kRCXPv0QpiNgt3ZMgfvHDQUM3i06Pnv\nn0ryGcuii5Qz+gMrILIJ4RiRywKBgQDTBwS/XCT3GpUuHsWygVeOYmFauzH/KGrQ\nPNfBFLxqodzm/4TtuafFD96EeK2oYEFYbXLzzXw5gt/J3oKRkCcW+S6yyQ5SQRPR\n6uh3jK65wkFXml8KdyLMW9OXh6PXj1PPt0kEkzrWtYxMR03/0yYznZgp2MhtKTzl\n4021cpeNSwKBgAHXyVTO4q+lrQk2JSbXfSbY8v1/gun8Ai9oWQqvK2EQ6MKDVVjD\nREfhCsdnrlezpcp7p3UmsN6IUuDmobwGn/d6HnU7TkVHSfk0dOPLZoI064TmhqBO\n6v8RUrnakupmtaRBU3wD24TXiq7bH6AmtNs1RKt6oGjwF3wI6C9Y6uWXAoGAB2CA\nbvwWorjALEuRF6tj1ytjQdu3ZLcR/NOTq0FBUOz1nvGhwPmzfrUOT000rOUog6HX\n2eP+CrijgBgSMmp6o1f0pPVYVdHGkpkGpV86oG3FAP35gpElm0U+gVaRiLCO+nzq\nxYksDmNsUyJO/Llx5W4F6riUURSW92ZZyhUGbT8CgYAC3ps1EcpgdpIw4FiPFYYD\nJaOA1mpxFIR0ZQ8vbVpyC1n19QrIGULPSA62Vhd2aoZaFCRXrHnZ6CQS0NCX2abG\nBqLkA3lbJJGDVFTPAfzxnKfMkqod7I206adzwxNxGX6TjLAp3jUxtqR1xGag0V6z\n+bnY5RwUnfDZZyCHOjDgYQ==\n-----END PRIVATE KEY-----\n";
import { X509Certificate, createPrivateKey } from 'node:crypto';

const selfC = new X509Certificate(SELF_PEM);
const ca = new X509Certificate(CA_PEM);
const leaf = new X509Certificate(LEAF_PEM);
const leafKey = createPrivateKey(LEAF_KEY);
const caKey = createPrivateKey(CA_KEY);

console.log('serial / days / ca flag:', leaf.serialNumber, Math.round((leaf.validToDate - leaf.validFromDate) / 86400000), leaf.ca);
console.log('SAN string:', leaf.subjectAltName);
console.log('exact host ret:', JSON.stringify(leaf.checkHost('leaf.myca.test')));
console.log('wrong host === true?', leaf.checkHost('evil.myca.test') === true, 'is undefined?', leaf.checkHost('evil.myca.test') === undefined);
console.log('SAN wildcard on self:', selfC.checkHost('x.sub.devtest.invalid'));
console.log('checkIP 127.0.0.1 / checkHost IP:', selfC.checkIP('127.0.0.1'), selfC.checkHost('127.0.0.1'));
console.log('verify CA sig / self sig:', leaf.verify(ca.publicKey), leaf.verify(leaf.publicKey));
console.log('checkIssued direction (leaf<-ca / ca<-leaf):', leaf.checkIssued(ca), ca.checkIssued(leaf));
console.log('private key pair match / mismatch:', leaf.checkPrivateKey(leafKey), leaf.checkPrivateKey(caKey));
try {
  selfC.checkIP('not-an-ip');
} catch (e) {
  console.log('checkIP non-IP code:', e.code);
}
```

| 本机实测行为与易错边界 | 参数与返回类型 | 本机实测行为与易错边界 |
|---|---|---|
| `new X509Certificate(input)` | 接受 PEM 字符串或 DER 二进制 Buffer（Uint8Array 也可），纯内存构造 | 非证书文本抛 `Error`（`ERR_OSSL_PEM_NO_START_LINE`），非字符串非 Buffer 类型抛 `TypeError` |
| `.raw` / `.toString()` / `.toJSON()` | `raw` 是 DER `Buffer`；`toString` 与 `toJSON` 都返回 PEM 字符串 | `JSON.stringify` 会把证书实例序列化为 PEM 字符串而非字段对象；想导字段需手工挑属性 |
| `.subjectAltName` 与 SAN 解析 | 返回扁平字符串或 `undefined`（无 SAN 扩展时），分隔符是逗号加空格 | IP 项前缀是带空格的 `IP Address:`；按 `, ` 切分后按 `DNS:` 与 IP 前缀提取最稳 |
| `.checkHost(name[, options])` | 检查 DNS 主机名是否匹配证书名称，返回匹配字符串或 `undefined` | 成功返回匹配规则字符串（通配命中返回通配符本身），失败是 `undefined` 而非 `false` |
| `.checkIP(ipString)` | 只检查 IP 地址 SAN 是否包含指定 IP，输入须为合法 IP 字符串 | 匹配返回 IP 字符串、不在 SAN 返回 `undefined`；传非 IP 字符串抛 `ERR_INVALID_ARG_VALUE` |
| `.keyUsage` 与 `.ca` 属性语义对照 | `.keyUsage` 实测返回 EKU OID 字符串数组或 `undefined`，`.ca` 反映 CA 布尔标志 | 名字误导性极强：它不是 KeyUsage 位掩码！判断服务端用途需查 OID `1.3.6.1.5.5.7.3.1` |
| `.verify(publicKey)` 与 `.checkIssued(ca)` | `verify` 验签需传 `KeyObject` 公钥；`checkIssued` 参数是签发者证书实例 | `X.checkIssued(Y)` 表示 X 是否由 Y 签发，方向易写反；两者都不验证系统根信任与吊销 |
| `.checkPrivateKey(privateKey)` | 本地核对证书与私钥是否配对，参数必须是由 `createPrivateKey` 生成的私钥 KeyObject | 配对返回 `true`、不配对返回 `false`；直接传 PEM 字符串会抛 `ERR_INVALID_ARG_TYPE` |

## 上线前离线体检证书域名、有效期与私钥配对

替换 HTTPS 证书前，最怕测试证书误上生产、证书与私钥不配对导致握手失败，或 SAN 与预期不符。用 `X509Certificate` 写本地体检脚本很顺手：解析 PEM 后先用 `checkPrivateKey(createPrivateKey(keyPem))` 核对配对（须先把私钥转成 KeyObject），再看 `ca` 标志，并用 `validFromDate` 和 `validToDate` 对明确的上线时间点做毫秒比较确认覆盖窗口。

校验域名和 IP 时先用 `net.isIP` 分流：IP 走 `checkIP`、域名走 `checkHost`，用返回是否为字符串或真值判断通过。确认叶子由指定内部根 CA 签发时，除了 `leaf.checkIssued(root)` 和 `leaf.verify(root.publicKey)`，还应核对根 `fingerprint256` 等于预期固定值并检查 `root.ca`。全程离线、私钥不出本机内存；内嵌私钥仅为复现示例，生产环境应从受控位置读取。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
const SELF_PEM = "-----BEGIN CERTIFICATE-----\nMIIDfDCCAmSgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADA2MRwwGgYDVQQDDBNh\ncHAuZGV2dGVzdC5pbnZhbGlkMRYwFAYDVQQKDA1EZXZUaXBzIFByb2JlMB4XDTI2\nMTIyNjA4MDM0NVoXDTM2MTIyMzA4MDM0NVowNjEcMBoGA1UEAwwTYXBwLmRldnRl\nc3QuaW52YWxpZDEWMBQGA1UECgwNRGV2VGlwcyBQcm9iZTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAKpH2vBRj1PfnEa0zmCAnPMCNvsK6/FirvRO88Ij\nb95zARpKNddx8+p3tUBSIf9MgibvcaWKhOMUV6YLD9WeXs6/d2TjPXtN5e2VYFAd\nKjFEN/d5bA9kgBdUdmTFp5e6lt2i2F51fpP8YCg8Ejzne/OQX2ubY47+PaF2oG2u\nfJTkRmy/nCoZiCOUIc80hhO0yn87Oe4PaoUrokU4B1575kS0zuJu6pza0wJqa+ST\nsh5JkL4w4OQellUHU1dx3OXnFtyAl7pgaErmj0HSQ1c3hpLzFYFurSgQvn3ZQt3K\nY/QX6Hbsx1E5ktLfIyd0ZDK80sqkyEJt70XjWu+1VhVEMC8CAwEAAaOBkTCBjjAd\nBgNVHQ4EFgQUkXZ6HLN0CQLUKvmhBd7hnTAxFkowHwYDVR0jBBgwFoAUkXZ6HLN0\nCQLUKvmhBd7hnTAxFkowDwYDVR0TAQH/BAUwAwEB/zA7BgNVHREENDAyghNhcHAu\nZGV2dGVzdC5pbnZhbGlkghUqLnN1Yi5kZXZ0ZXN0LmludmFsaWSHBH8AAAEwDQYJ\nKoZIhvcNAQELBQADggEBAD5g/vyEqE9x69ITbneL0WCNpmFdKaZaOzl83FYKgs35\nWduAX8gjjO4eOwL/UpySImzzvRrR8HO56GM4MafZAOJqIo8T0gl3XSsVLuXDCqc5\noE4DMNXb11oTQD3M9lROIc27XM5DUaXXSdfmUOQf/Wnz58T+i20ljhRLUHgJBOnx\nNG05nNr3rv0NX0c2dlzToUM26UnRG7irg3eqZIHVrYciAj6V1+6l1m1bVu2UZWQV\nNr0h4Ke8n7omXGcIs6Lpz8r/bWPgI2ogch0pnDuYS95Ne7zQkYxcX+b+PA5ZuaYi\nS+lPSyrrLUfnjTj5LBQL32ahZaLV8/GRlz+QWFlX2RM=\n-----END CERTIFICATE-----\n";
const SELF_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCqR9rwUY9T35xG\ntM5ggJzzAjb7CuvxYq70TvPCI2/ecwEaSjXXcfPqd7VAUiH/TIIm73GlioTjFFem\nCw/Vnl7Ov3dk4z17TeXtlWBQHSoxRDf3eWwPZIAXVHZkxaeXupbdothedX6T/GAo\nPBI853vzkF9rm2OO/j2hdqBtrnyU5EZsv5wqGYgjlCHPNIYTtMp/OznuD2qFK6JF\nOAdee+ZEtM7ibuqc2tMCamvkk7IeSZC+MODkHpZVB1NXcdzl5xbcgJe6YGhK5o9B\n0kNXN4aS8xWBbq0oEL592ULdymP0F+h27MdROZLS3yMndGQyvNLKpMhCbe9F41rv\ntVYVRDAvAgMBAAECggEABqJYtqw2zVRqSPGaaMrEp/hvc/BvqNk+FRP5De3w2dXZ\nNnurBVh8jFIFpG/kFdzr5TXG/mVwhU2xly0vJ2oi1M3uNOa1lSw/x7XeKWuOzUSU\neaEoGKFtwXrvnJV8JhPa9N+iARbKy7E1fdvOn24qt3Pp2SNrXugri92MpTlQbpc1\n3kZQIyUfqiUpHWNh7Iyzvw9ncqDX62bx9DgWNXC+CCXNmYK822gkHZB4SfQIOih3\nDk0ENQ96JIQLO+xzU1zKqfzMNAF1lNziOLJpnos2qB9tLxJO6Lpmh081hiMq6N8c\nMcadnPIqV8tIcKH4bb6RhPWQfU9YjuPEmja/ikOnAQKBgQDmUJsgsvp6MgoTP27N\nMu+xCs+2FpiSEHsoWhb72B7btx9SwDL6N75ZOUitE7YOv8yG2zYLoFq5TMNr6ibT\nw1gtYCfJnpNo09iXrNlI6fhdxGH0J0RNxfpPopG0bh2HwnTnbXGnJtfs9AW6O0N9\npDWMZuQ0DN8+kIzaa385Jj7jIQKBgQC9RUxYS2orSwXrjIOeandEY+28lhCXVA0d\nfqR6U82nZ+b9NIPBhm54aVtxkom8Jd8sO5p28dmZhhuOqmrLICPluzss8R+WbQx0\namX2uLF4afaY4V5PTedzoZ9NMsfkemyfXFldkb1KgNeDzRGle4M0Y9gYZjvjSH0N\nnnphz9H5TwKBgFUqNVLQHAMXgdZAPI6waSXEY65niJ9qbMAtIBacgjyo6HJHFBKm\njkKcBh3KDiZCEjVD1iZSc3nVwuWivhzMPUz6I3xQoR3ASHU9u1NVATxbJAWOh5li\nvf64lLxtg4nyBByXwdEXcfzy9zM4Ouq4z/xNB9GfeOW/ufYCjhbp55NBAoGAb7yT\nf6S1/u0Bh7eilElCM+vSk/z7unryazEypM0IogXjBiSUjBFy8j8wrvHVwm+ROynM\n3N+WmN3lMupEtbo5tww7uSJ4hXPHYIrXuzn5+56C6GpUJPlW5JrL0uVhwO7NZZ89\nWtIJMAy0LqlH+6vZH3q6Pl1MibdnrDyc/1WTHl0CgYADaZM5B40nDZgeFeJ/sKrQ\nWXbUXnnZ9zGqlIatWwU4InTFynfWpzglYZUib16+qHrLLRGjPNhLjrp3q7TRZoHu\n4NfJmbpVn1EfLBZsAI+Qzyrs0/LCJ6cH9MVWx1aK2MIWESgg3ul9xjF8b34pqfL5\n6JfDSShb/ueJ4Yjx9pTLxA==\n-----END PRIVATE KEY-----\n";
const CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIDHTCCAgWgAwIBAgICIAEwDQYJKoZIhvcNAQELBQAwHzEdMBsGA1UEAwwURGV2\nVGlwcyBUZXN0IFJvb3QgQ0EwHhcNMjYxMjI2MDgxMjMwWhcNMzYxMjIzMDgxMjMw\nWjAfMR0wGwYDVQQDDBREZXZUaXBzIFRlc3QgUm9vdCBDQTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAIz7GIiZLOji+UchsRi7Jp29/hsWSoxGtD30SB8d\n8/PhxSYirzWC7yL6+jFIw1Va/LY9JLfriLBaNLHUdRZbhn8r7MJQKs+vktmp+PRd\nA2Wqx8ZM5Zo+HN22YBRbBwFB0O30vV2jVDNNrqsSbXNWyd5jBCkXdId7daB5F+ZH\nkxIxFwC+FwimVkGMHnWzGqY1fm/bT6Lsg9+Bd7wmE/mzFk1FsMvjAiLCaJyPXVnu\n/uiR0VkcR5awb7Q4N1J+T+j2pOC0gXlRnX0CESTFJrQIHEYbFeqt8P2BgMgnfLft\nP61fPykG8J7gnvwsA6YZA72C1UvZ3XfqmabihhUv3BIS4VkCAwEAAaNjMGEwHQYD\nVR0OBBYEFPeFHxZ9HA0ShLuJGdRwZM2MJXhiMB8GA1UdIwQYMBaAFPeFHxZ9HA0S\nhLuJGdRwZM2MJXhiMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMA0G\nCSqGSIb3DQEBCwUAA4IBAQCDn4ANFIibMnUqD4J9exVDcFakiA2hp2eDpsG0wJEJ\nKGfNnsBSTl/eQKHvFfyWNgPheqedf8El2ms23mF9I4uMdOXObWHnvD3foZe5lTgJ\nxs/Ulvlc/uqYAFBFwtuUaV4vQ+4J4XBw/7V36NCOop3TSZAVpGHU9DY2gC2bp1j0\nBx2nKXc1Dc1dAL8MCWqqFxshxIJdSiGtQaad+fFJpq7f6hJgmuawoz85szi+43tM\ncYpKU2PBX3g9nevh+GxZDZMwVgtWsxB4iUwrHLYiUBS/jW8UwD603CWTxVQ50K5R\nZFpzkQcc/hu30OIfckjtI/hEKPdTq7sp10bYUl7AfgYm\n-----END CERTIFICATE-----\n";
const CA_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCM+xiImSzo4vlH\nIbEYuyadvf4bFkqMRrQ99EgfHfPz4cUmIq81gu8i+voxSMNVWvy2PSS364iwWjSx\n1HUWW4Z/K+zCUCrPr5LZqfj0XQNlqsfGTOWaPhzdtmAUWwcBQdDt9L1do1QzTa6r\nEm1zVsneYwQpF3SHe3WgeRfmR5MSMRcAvhcIplZBjB51sxqmNX5v20+i7IPfgXe8\nJhP5sxZNRbDL4wIiwmicj11Z7v7okdFZHEeWsG+0ODdSfk/o9qTgtIF5UZ19AhEk\nxSa0CBxGGxXqrfD9gYDIJ3y37T+tXz8pBvCe4J78LAOmGQO9gtVL2d136pmm4oYV\nL9wSEuFZAgMBAAECggEAPEInHlu6YmCBg/HWrGdx/gJzVkiU3Jhr+f8rxIEdAKUD\ni2VP1mN8q0rzHZWoSBd35L0FsMcvyZEE7O2OjlvYhQrVS8jQQ60b64VHL8uB5Da2\n5P+BNAhQdkO5lXnC6Lqk/tCZECj7mGIfwmdB+QajijZwVM/9stsGT+zyVi9JoYBP\njt3TsBlZOPHeDk6alSEEZUn0XPijXFws1m5SIiKVQLHAqllnZYOXLhf9Y5/CCvu3\n77q86rIthGcOqHfBfBqB85F+ONHPikoXrevmJbP7js87iMVRCbWqrnSzXmu4/uV6\nxLNnRQ1Bqo8eO+PVFXxqJBTnyNeaWv0MBpIKEPTEMQKBgQDCU9DQFkQf7G7CeWG/\naXi2Zyhl6+0iEp2Ge9twKSQ+FgPcNJairJterd0K6TANGg51yJdJpo4Hcyb3k238\njUwhXfslnfSR9VeLG67UmUHB+TPtsf+C2dfJtWpPPzNI0i8oytU+bIVWfMXij9DH\nI90NVNiChABsdJLYlHTVdqqBwwKBgQC5uR+zY+E7Px3On3XLWzEpNvT9nGmS0AB7\nQwp6uMpKNAyhHpvdoBdZm8uySwvhE146FaGSmOJSswGl9ely8Yt1hwGTnq47asWq\noLAS2TX7hbi/FkZNilwj5glz7C2Fuo63DBHt7LaJwFny7Rn8GpDpQzuW/3jTEBm6\n/tQ+U8TiswKBgDyInXBkrz3+iZYc950HvumbAtOVBZ5qjBV7eaTbvAV3GCa9Xvs3\np4J7yHKAp049gqmgHbh8oJujfEz86PMWFNQEEZrrNGdPNMEJk5F4WCqTdWCi5QQe\n1gBoecBL4K7bgoNDg9/ZMEP7xCzKPe/6tP5VIsitU/B089VxkV95gq2/AoGAUsqa\nvh51RjMBt51QJoIVbTkJh5DVY1QEEu602jZMPz3qr1x0wRxfrFuON4HK3uACbkQ8\nTZyHr7QKtQ/lrI7Oy2qOol7nbqdPTJvrQcvAi8p1rAFi/6gBISOn7RxIwseCXUkt\nKPIQAWJU9r0Ji1/QX5vQEaT7GKOhxMFanho7t48CgYALsCr6+9dZGOINfpYeZ/E1\nYFwRAXzPBHHTMaIUswQhrVq0mmgM7qvPbwJV6T4OwC/GIkfc02Pl03antx8pOxc8\nVVAfNFuPfxu2bUmY0mQpVZMd8S1w8JV4Fz0rBInVK9KiBk4R4jXwF1LjTFNz5ym5\naDsKZH3nOjyzGDBeIlwQcg==\n-----END PRIVATE KEY-----\n";
const LEAF_PEM = "-----BEGIN CERTIFICATE-----\nMIIDXDCCAkSgAwIBAgICIiIwDQYJKoZIhvcNAQELBQAwHzEdMBsGA1UEAwwURGV2\nVGlwcyBUZXN0IFJvb3QgQ0EwHhcNMjYxMjI2MDgxMjMxWhcNMjkwOTIxMDgxMjMx\nWjAZMRcwFQYDVQQDDA5sZWFmLm15Y2EudGVzdDCCASIwDQYJKoZIhvcNAQEBBQAD\nggEPADCCAQoCggEBAMkiVmYmygGyrl4yUB04ZLAnxU277byy9P5s4e4g10UbrEAb\nmXncA6ssz3tklEcpiWVseJwnm6uRnoEKa+YMQ9sjst1PtDchvbpCk8AS4x7JtIwD\nsQyVlV6359vn/tPJWoqmd0kEgXYY42xl5SfzI7adpl5yLy95mGHwLWPuBj3dpRc6\n5wEnhA/Tp29RerCPM/XxjeOa8IpdKWBlDe831ZZcSoJiqOQtiFULRV5ssXvYiwtN\nX/HIvmb41GGd6iEKaEhBMJS23AOIViz5Sv5yqt2cnUSDvs0QZa9WpSrWe1BKVtH9\na/YoZqGY9WRurJK5HnqzI/xSVBi4du5z0N88hXkCAwEAAaOBpzCBpDAMBgNVHRMB\nAf8EAjAAMCgGA1UdEQQhMB+CDmxlYWYubXljYS50ZXN0gg1hcHAubXljYS50ZXN0\nMB0GA1UdJQQWMBQGCCsGAQUFBwMBBggrBgEFBQcDAjALBgNVHQ8EBAMCBaAwHQYD\nVR0OBBYEFLaEupT4YFFbHzN1nkY/icwXSWtKMB8GA1UdIwQYMBaAFPeFHxZ9HA0S\nhLuJGdRwZM2MJXhiMA0GCSqGSIb3DQEBCwUAA4IBAQBXScdm9GAkSQZDluH/kkRC\ntI1WUN1ayZ8JG/trf1bas8WUiAfcTzzeM0N/EfLjXA7um+8rhu+g4wMczy38tEtq\nSgRC60mWW9wBGPc6t4RqIqvoL4ywiAsiM+TxtiAFdy4TcEMWq24boHIV2BRKCY+w\n8o10KI6SyEnilXmSkGCeAAYMauoLDYWQJ7/S+8LEpx/iRRgXhngCAoofsGD7n8Fh\nAKCMRu+IMoqR7D3n+SQwXsd3y1OqsewK7AJ+eX+alax0tk54dAOOMLqzrz7r4lAz\nrLRFh1hvdGEgiELPl/VF3DDpMHzPVQ4mLQpkl3Z1It/HPq6Z8WW8NlMnkvz/SRmW\n-----END CERTIFICATE-----\n";
const LEAF_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDJIlZmJsoBsq5e\nMlAdOGSwJ8VNu+28svT+bOHuINdFG6xAG5l53AOrLM97ZJRHKYllbHicJ5urkZ6B\nCmvmDEPbI7LdT7Q3Ib26QpPAEuMeybSMA7EMlZVet+fb5/7TyVqKpndJBIF2GONs\nZeUn8yO2naZeci8veZhh8C1j7gY93aUXOucBJ4QP06dvUXqwjzP18Y3jmvCKXSlg\nZQ3vN9WWXEqCYqjkLYhVC0VebLF72IsLTV/xyL5m+NRhneohCmhIQTCUttwDiFYs\n+Ur+cqrdnJ1Eg77NEGWvVqUq1ntQSlbR/Wv2KGahmPVkbqySuR56syP8UlQYuHbu\nc9DfPIV5AgMBAAECggEAJ3HM+N6NijS0/nMmg/x9vpAmIP8EehesdUL8MduN7Bcn\nujDPcfcEXyr8C6pna+dI8zOJGbKo1EZMC+lzzJtGKXFAUCej45YB48fPuwDZOr36\n4uSMcbfaIce2OEmwj28zCvLnfNHd47+wxh7biHCl5dfX+ziwaUKS8E4OUMUqwzHd\nxGyTfdIfzTtHocuMlpAsOlehODRs0OP0FNh36mpzF/o/T7/k0o8TKRkUuiAFnqKq\nYD3f86hICwfbeKpw7/KO90UFIRMeZxprPqx+fky0rOIq0vGu6gJXNCS9hNTjHM1x\nOaqtMc2JZmLZpuqb93s13XOvbXU5Yet5LTgTAseHgwKBgQDz/5Kqx13iMPeqwqT4\nkt+XlWDxQu2jYt4U9mf31Z/th+0VQJLtLpFmkSX8GbphOSTJaPSFgdIWVpSLYhL1\nU0LEkc8Mzpx87YMZkFcDxTL/L/SHhbPj1kRCXPv0QpiNgt3ZMgfvHDQUM3i06Pnv\nn0ryGcuii5Qz+gMrILIJ4RiRywKBgQDTBwS/XCT3GpUuHsWygVeOYmFauzH/KGrQ\nPNfBFLxqodzm/4TtuafFD96EeK2oYEFYbXLzzXw5gt/J3oKRkCcW+S6yyQ5SQRPR\n6uh3jK65wkFXml8KdyLMW9OXh6PXj1PPt0kEkzrWtYxMR03/0yYznZgp2MhtKTzl\n4021cpeNSwKBgAHXyVTO4q+lrQk2JSbXfSbY8v1/gun8Ai9oWQqvK2EQ6MKDVVjD\nREfhCsdnrlezpcp7p3UmsN6IUuDmobwGn/d6HnU7TkVHSfk0dOPLZoI064TmhqBO\n6v8RUrnakupmtaRBU3wD24TXiq7bH6AmtNs1RKt6oGjwF3wI6C9Y6uWXAoGAB2CA\nbvwWorjALEuRF6tj1ytjQdu3ZLcR/NOTq0FBUOz1nvGhwPmzfrUOT000rOUog6HX\n2eP+CrijgBgSMmp6o1f0pPVYVdHGkpkGpV86oG3FAP35gpElm0U+gVaRiLCO+nzq\nxYksDmNsUyJO/Llx5W4F6riUURSW92ZZyhUGbT8CgYAC3ps1EcpgdpIw4FiPFYYD\nJaOA1mpxFIR0ZQ8vbVpyC1n19QrIGULPSA62Vhd2aoZaFCRXrHnZ6CQS0NCX2abG\nBqLkA3lbJJGDVFTPAfzxnKfMkqod7I206adzwxNxGX6TjLAp3jUxtqR1xGag0V6z\n+bnY5RwUnfDZZyCHOjDgYQ==\n-----END PRIVATE KEY-----\n";
const CN_SAN_PEM = "-----BEGIN CERTIFICATE-----\nMIIDOTCCAiGgAwIBAgIDAJmqMA0GCSqGSIb3DQEBCwUAMCIxIDAeBgNVBAMMF2Nu\nLW9ubHkuZGV2dGVzdC5pbnZhbGlkMB4XDTI2MTIyNjA4MDkyNFoXDTM2MTIyMzA4\nMDkyNFowIjEgMB4GA1UEAwwXY24tb25seS5kZXZ0ZXN0LmludmFsaWQwggEiMA0G\nCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQC92R7nIkSr13O9Oo6UY6kfilQiCbNc\nS0ve9g+uiysOGgwNcd6DN8+27bjECoy9D0aC/gmL+3UyPIL1skf7iKDcmNRvrFYX\nurx12pCa9BjA1s06+ffE6Y8IfWprQcjVVMwgyekyle2ZVDNK4sV//l2TeRZ/UgWE\nsTUSceMoqg7B0pDtdp377WrqHSwApPpPvrK+TJ0XitWyWGCEJLhkp7IbuPCCjVU6\nJSpontoiZ2isWs+X9tduNv9c53egvOhs5YRLgrAkYDotSQkWT+DXgaF+gHesi+cB\nb6W0sF1Lp/FXjxbf2fTzJjlcbDJxudTKO+MsOobWcYyYSEkUCtB8nyfXAgMBAAGj\neDB2MB0GA1UdDgQWBBTnb8iWzX7tw1XT4EYmciEDu80RrjAfBgNVHSMEGDAWgBTn\nb8iWzX7tw1XT4EYmciEDu80RrjAPBgNVHRMBAf8EBTADAQH/MCMGA1UdEQQcMBqC\nGHNhbi1vbmx5LmRldnRlc3QuaW52YWxpZDANBgkqhkiG9w0BAQsFAAOCAQEAUQOs\nh5tGPDGBrqJQpAweOI4pu+tk0iYsM9aRIJIZvj9BTAcEPZBsrOllLn6BtpT+dl+q\nqFv6IUYzgH37atSVbfBsyRLCixU8wLOJXWswVg5KLDpn4zDyb6tbcfIIXdmOMYDI\n4fe647TLLTYNnD4gO+fXtc4qHSfenBbea9omimIBW+Ywi+tyl8jx/kIYH4PcvpG1\nh9Idz98lQ4EfdQeCtCauAHnoKQtRsEDAaobEt/wPUf86gBZfsLjevYwlB+eXZ5dG\nrkRi89Tb+8w4Bj0aJ0ykYHUgJrTiSjlwbzP27+ZEScbYpFXcfA1rsPQtWozgF14s\nzk9Bo5aDcyRfsF/Sng==\n-----END CERTIFICATE-----\n";
const NO_SAN_PEM = "-----BEGIN CERTIFICATE-----\nMIIDETCCAfmgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADAgMR4wHAYDVQQDDBVm\nYWxsYmFjay5leGFtcGxlLnRlc3QwHhcNMjYxMjI2MDgwMzQ1WhcNMzYxMjIzMDgw\nMzQ1WjAgMR4wHAYDVQQDDBVmYWxsYmFjay5leGFtcGxlLnRlc3QwggEiMA0GCSqG\nSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCsXqkN6/3eekpOw0jukQOE5b0Bi6RYGXwP\nGRsZPbBTsg5sBM/j0awtXqK3YYL8ya+7HypdsXO4RH+V7wmG4PHubgKieQFTiTm0\nohWocOKLvNKn2AxlKvAaKvd6qoeNGZaxjhDKs90ZeSc2kFpg36GxSg0tA7+lD3cj\nfKaHOKpTD+YeDtVKgmwDMTEKpO8pyj+PxXoLJuGVwYewxrOMHni/WPPaeJQTnGVH\nUP30VfQTUiKPHMLHrd6++m4aHPC9FQeaUnmTgGXJioeV47z1VrHfTqVaDjnfHr9J\n8jjRRKBtNbMJVODATrkuXYepKf9DXwLUtZPNori4ghy4+nLyh/AjAgMBAAGjUzBR\nMB0GA1UdDgQWBBSEdw/xQgE0zGVa1hWd0u/NXLXPSjAfBgNVHSMEGDAWgBSEdw/x\nQgE0zGVa1hWd0u/NXLXPSjAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUA\nA4IBAQADOYihZtA2/Fk6gzV+wkKatwx8ph/LT8itybwqprwdWJwREyG/wB2hEWAP\nWzFXHFCbUVuncQVuYaaDoQPGpKijEZdrMec3wz/mJH42CPQr9GHDIZ7sTgGLAu46\nAxlTwtZXibtlFvXJ5bX57e96oWLjwg4xAbpGvX7123YeSjntcj4RgBreB7ticHb1\nowcC3+HltwQQu+RxNPpu/GWBcATZgcBdbhsND4jbyqKOUitjJIY/aTntNmK34nLf\nqWg7yF59z5uLo2O+Vg2rlcaqhdNdHWD7IWDaqE7oVpDpSDOJ76vMxobPpPRDoAKq\n2Fm8PcTQ0jOUUN1E595d1KOHBV2Y\n-----END CERTIFICATE-----\n";
const PARTIAL_PEM = "-----BEGIN CERTIFICATE-----\nMIIDJzCCAg+gAwIBAgIBdzANBgkqhkiG9w0BAQsFADAfMR0wGwYDVQQDDBR3d3cq\nLmRldnRlc3QuaW52YWxpZDAeFw0yNjEyMjYwODMwNTdaFw0zNjEyMjMwODMwNTda\nMB8xHTAbBgNVBAMMFHd3dyouZGV2dGVzdC5pbnZhbGlkMIIBIjANBgkqhkiG9w0B\nAQEFAAOCAQ8AMIIBCgKCAQEApnmc0sgKs9I0NPptAtBtCpRoAcUtnrNyGA3OIyN1\nH2CrXbmVWyg23UZY5vL0aRxA9mGmgmhDmNK/tJDDsBvF9DXQNGyCJXrBYEVqcYTS\nHrZydjhlH5pDx2QO2TkyDZ95VUMWinW1xUbrRMgfmva4T495UCilD/u4RBjB/4FA\nE6bdDye9llGgnzSyi3K5ijlXzwD0keMrfC+bBLuaFJXeHK5MM0sfHXnIk4BF+IdP\n88l+z43Onx6gShdNUkrL/UbJea9vON4KIgViXPg8gDmUE44Zal47P7TJc8fWJJ8M\nOwJEg2+3zqQXiVhMv2z3UgS3uP7xzD95daJT/ivhRFJ1UwIDAQABo24wbDAdBgNV\nHQ4EFgQUdVk9QgABk/s9ezx9KBrxZUzheC8wHwYDVR0jBBgwFoAUdVk9QgABk/s9\nezx9KBrxZUzheC8wHwYDVR0RBBgwFoIUd3d3Ki5kZXZ0ZXN0LmludmFsaWQwCQYD\nVR0TBAIwADANBgkqhkiG9w0BAQsFAAOCAQEAPezufrHJEqPYSS6Gen2HP8CNTXOU\n2TaYRmAr045rVEkRQJGDZbixgBdkD46rcicy3m6T7AK2xM9YhQCp7VuBe8c9gX+Z\nVMktWagp4xUxTmF0dLeePmkQoBbcv5fAibq5b++dIwjlyr+7SoEnf+VQyytlKYUa\nCtXE3dUUIbkziZlSJ8TWMZtdoDvP8HbJeszi2XEZBu8GWcL3hyONdlU0oBdPKe16\nw5erhUs4WMnBHH/XmMfhkGrTHah6na93HQjQZY/RT8Uhkf+53sCFkeXb4QRBrTPb\nyjdzWry1HtRe5b6vwmewvoFHod+5BGFAmhzp6R4G30QwmrfPiunWP/V+lQ==\n-----END CERTIFICATE-----\n";

import crypto from 'node:crypto';
import net from 'node:net';

const { X509Certificate, createPrivateKey, createPublicKey } = crypto;

const selfCert = new X509Certificate(SELF_PEM);
const caCert = new X509Certificate(CA_PEM);
const leafCert = new X509Certificate(LEAF_PEM);
const cnSanCert = new X509Certificate(CN_SAN_PEM);
const noSanCert = new X509Certificate(NO_SAN_PEM);
const partialCert = new X509Certificate(PARTIAL_PEM);

const results = [];
function runCheck(key, fn) {
  try {
    results.push([key, fn() === true]);
  } catch {
    results.push([key, false]);
  }
}

function captureErr(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e;
  }
}

function isArgTypeErr(e) {
  return e !== null && e.constructor.name === 'TypeError' && e.code === 'ERR_INVALID_ARG_TYPE';
}


function parseSan(san) {
  const out = { dns: [], ips: [] };
  if (typeof san !== 'string' || san.length === 0) return out;
  for (const item of san.split(', ')) {
    if (item.startsWith('DNS:')) out.dns.push(item.slice(4));
    else if (item.startsWith('IP Address:')) out.ips.push(item.slice(11));
  }
  return out;
}

runCheck('ctor_pem_der_and_json_serialization', () => {
  const fromPem = new X509Certificate(SELF_PEM);
  const fromDer = new X509Certificate(fromPem.raw);
  const fromU8 = new X509Certificate(new Uint8Array(fromPem.raw));
  const wrapped = JSON.parse(JSON.stringify({ cert: fromPem }));
  return (
    Buffer.isBuffer(fromPem.raw) &&
    fromPem.raw.length === fromDer.raw.length &&
    fromDer.fingerprint256 === fromPem.fingerprint256 &&
    fromU8.fingerprint256 === fromPem.fingerprint256 &&
    fromPem.toString().startsWith('-----BEGIN CERTIFICATE-----') &&
    fromPem.toJSON() === fromPem.toString() &&
    typeof fromPem.toJSON() === 'string' &&
    wrapped.cert === fromPem.toString()
  );
});

runCheck('ctor_invalid_input_error_codes', () => {
  const e1 = captureErr(() => new X509Certificate('not a certificate'));
  const e2 = captureErr(() => new X509Certificate(''));
  const e3 = captureErr(() => new X509Certificate(null));
  const e4 = captureErr(() => new X509Certificate(123));
  const e5 = captureErr(() => new X509Certificate(selfCert.raw.subarray(0, 100)));
  return (
    e1 !== null && e1.constructor.name === 'Error' && e1.code === 'ERR_OSSL_PEM_NO_START_LINE' &&
    e2 !== null && e2.constructor.name === 'Error' && e2.code === 'ERR_OSSL_PEM_NO_START_LINE' &&
    isArgTypeErr(e3) && isArgTypeErr(e4) &&
    e5 !== null && e5 instanceof Error && typeof e5.code === 'string' && e5.code.startsWith('ERR_OSSL_')
  );
});

runCheck('subject_issuer_serial_uppercase_hex', () => {
  const flatSubject = selfCert.subject.replace(/\n/g, ', ');
  return (
    selfCert.subject === 'CN=app.devtest.invalid\nO=DevTips Probe' &&
    selfCert.issuer === selfCert.subject &&
    selfCert.subject.includes('\n') &&
    flatSubject === 'CN=app.devtest.invalid, O=DevTips Probe' &&
    caCert.subject === 'CN=DevTips Test Root CA' &&
    caCert.issuer === caCert.subject &&
    leafCert.subject === 'CN=leaf.myca.test' &&
    leafCert.issuer === 'CN=DevTips Test Root CA' &&
    leafCert.subject !== leafCert.issuer &&
    selfCert.serialNumber === '1234ABCD' &&
    caCert.serialNumber === '2001' &&
    leafCert.serialNumber === '2222' &&
    typeof selfCert.serialNumber === 'string' &&
    /^[0-9A-F]+$/.test(selfCert.serialNumber)
  );
});

runCheck('fingerprints_and_signature_algorithms', () => {
  const certs = [selfCert, caCert, leafCert];
  return certs.every((c) =>
    c.fingerprint.length === 59 &&
    /^([0-9A-F]{2}:){19}[0-9A-F]{2}$/.test(c.fingerprint) &&
    c.fingerprint256.length === 95 &&
    /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(c.fingerprint256) &&
    c.fingerprint512.length === 191 &&
    /^([0-9A-F]{2}:){63}[0-9A-F]{2}$/.test(c.fingerprint512) &&
    c.fingerprint !== c.fingerprint256 &&
    c.signatureAlgorithm === 'sha256WithRSAEncryption' &&
    c.signatureAlgorithmOid === '1.2.840.113549.1.1.11'
  );
});

runCheck('validity_date_objects_and_fixed_day_spans', () => {
  const leafDays = (leafCert.validToDate - leafCert.validFromDate) / 86400000;
  const caDays = (caCert.validToDate - caCert.validFromDate) / 86400000;
  const selfDays = (selfCert.validToDate - selfCert.validFromDate) / 86400000;
  return (
    typeof leafCert.validFrom === 'string' &&
    typeof leafCert.validTo === 'string' &&
    leafCert.validFrom.includes('GMT') &&
    leafCert.validFrom.includes('2026') &&
    leafCert.validFromDate instanceof Date &&
    leafCert.validToDate instanceof Date &&
    leafDays === 1000 &&
    Math.round(leafDays) === 1000 &&
    caDays === 3650 &&
    selfDays === 3650 &&
    leafCert.validFromDate.toISOString().slice(0, 4) === '2026'
  );
});

runCheck('san_flat_string_and_split_parser', () => {
  const parsed = parseSan(selfCert.subjectAltName);
  const noneParsed = parseSan(noSanCert.subjectAltName);
  return (
    selfCert.subjectAltName === 'DNS:app.devtest.invalid, DNS:*.sub.devtest.invalid, IP Address:127.0.0.1' &&
    leafCert.subjectAltName === 'DNS:leaf.myca.test, DNS:app.myca.test' &&
    caCert.subjectAltName === undefined &&
    noSanCert.subjectAltName === undefined &&
    JSON.stringify(parsed.dns) === JSON.stringify(['app.devtest.invalid', '*.sub.devtest.invalid']) &&
    JSON.stringify(parsed.ips) === JSON.stringify(['127.0.0.1']) &&
    noneParsed.dns.length === 0 &&
    noneParsed.ips.length === 0
  );
});

runCheck('check_host_string_return_not_boolean', () => {
  const exact = selfCert.checkHost('app.devtest.invalid');
  const upper = selfCert.checkHost('APP.DEVTEST.INVALID');
  const wild = selfCert.checkHost('x.sub.devtest.invalid');
  const miss = selfCert.checkHost('missing.devtest.invalid');
  return (
    typeof exact === 'string' &&
    exact === 'app.devtest.invalid' &&
    upper === 'app.devtest.invalid' &&
    wild === '*.sub.devtest.invalid' &&
    miss === undefined &&
    (exact === true) === false &&
    (miss === false) === false &&
    Boolean(exact) === true &&
    Boolean(miss) === false
  );
});

runCheck('check_host_wildcards_scope_and_cn_fallback', () => {
  return (
    selfCert.checkHost('a.b.sub.devtest.invalid') === undefined &&
    selfCert.checkHost('sub.devtest.invalid') === undefined &&
    selfCert.checkHost('evildevtest.invalid') === undefined &&
    selfCert.checkHost('127.0.0.1') === undefined &&
    selfCert.checkHost('') === undefined &&
    cnSanCert.subjectAltName === 'DNS:san-only.devtest.invalid' &&
    cnSanCert.checkHost('san-only.devtest.invalid') === 'san-only.devtest.invalid' &&
    cnSanCert.checkHost('cn-only.devtest.invalid') === undefined &&
    noSanCert.subjectAltName === undefined &&
    noSanCert.checkHost('fallback.example.test') === 'fallback.example.test' &&
    noSanCert.checkHost('other.example.test') === undefined
  );
});

runCheck('check_ip_and_argument_error_codes', () => {
  const ipBadStr = captureErr(() => selfCert.checkIP('app.devtest.invalid'));
  const ipShort = captureErr(() => selfCert.checkIP('127.1'));
  const ipNull = captureErr(() => selfCert.checkIP(null));
  const hostNull = captureErr(() => selfCert.checkHost(null));
  const hostNum = captureErr(() => selfCert.checkHost(123));
  const smartCheck = (cert, host) => (net.isIP(host) !== 0 ? cert.checkIP(host) : cert.checkHost(host));
  return (
    selfCert.checkIP('127.0.0.1') === '127.0.0.1' &&
    selfCert.checkIP('127.0.0.2') === undefined &&
    leafCert.checkIP('127.0.0.1') === undefined &&
    selfCert.checkIP('::1') === undefined &&
    ipBadStr !== null && ipBadStr.constructor.name === 'TypeError' && ipBadStr.code === 'ERR_INVALID_ARG_VALUE' &&
    ipShort !== null && ipShort.code === 'ERR_INVALID_ARG_VALUE' &&
    isArgTypeErr(ipNull) && isArgTypeErr(hostNull) && isArgTypeErr(hostNum) &&
    net.isIP('127.0.0.1') === 4 && net.isIP('app.devtest.invalid') === 0 && net.isIP('::1') === 6 &&
    smartCheck(selfCert, '127.0.0.1') === '127.0.0.1' &&
    smartCheck(selfCert, 'app.devtest.invalid') === 'app.devtest.invalid'
  );
});

runCheck('verify_issued_and_private_key_checks', () => {
  const badVerify = captureErr(() => leafCert.verify('bad'));
  const badPk = captureErr(() => leafCert.checkPrivateKey('not key'));
  const badIssued = captureErr(() => leafCert.checkIssued('bad'));
  return (
    caCert.verify(caCert.publicKey) === true &&
    leafCert.verify(caCert.publicKey) === true &&
    leafCert.verify(leafCert.publicKey) === false &&
    caCert.verify(leafCert.publicKey) === false &&
    selfCert.verify(selfCert.publicKey) === true &&
    selfCert.verify(caCert.publicKey) === false &&
    leafCert.checkIssued(caCert) === true &&
    caCert.checkIssued(leafCert) === false &&
    leafCert.checkIssued(leafCert) === false &&
    caCert.checkIssued(caCert) === true &&
    selfCert.checkIssued(caCert) === false &&
    leafCert.checkPrivateKey(createPrivateKey(LEAF_KEY)) === true &&
    leafCert.checkPrivateKey(createPrivateKey(CA_KEY)) === false &&
    selfCert.checkPrivateKey(createPrivateKey(SELF_KEY)) === true &&
    caCert.checkPrivateKey(createPrivateKey(CA_KEY)) === true &&
    caCert.checkPrivateKey(createPrivateKey(LEAF_KEY)) === false &&
    isArgTypeErr(badVerify) && isArgTypeErr(badPk) && isArgTypeErr(badIssued)
  );
});


const bad = results.filter(([, ok]) => !ok).map(([k]) => k);
if (results.length !== 10 || bad.length > 0) {
  process.stderr.write('FAILED:' + bad.join(',') + '\n');
  process.exit(1);
}
for (const [key] of results) {
  process.stdout.write(key + '=true\n');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ctor_pem_der_and_json_serialization=true
ctor_invalid_input_error_codes=true
subject_issuer_serial_uppercase_hex=true
fingerprints_and_signature_algorithms=true
validity_date_objects_and_fixed_day_spans=true
san_flat_string_and_split_parser=true
check_host_string_return_not_boolean=true
check_host_wildcards_scope_and_cn_fallback=true
check_ip_and_argument_error_codes=true
verify_issued_and_private_key_checks=true
```

![Node X509Certificate SAN、主机匹配与指纹实测 终端实测输出截图](/images/node-x509certificate-san-checkhost-fingerprint-validity-output.png)

前五组检查建立数据结构、序列化、错误码、字段和指纹的基准。`ctor_pem_der_and_json_serialization=true` 验证 `new X509Certificate` 接受 PEM 字符串、`.raw` 返回 DER 编码的 `Buffer`、用 `.raw` 或它的 `Uint8Array` 副本再次构造证书实例得到的 `fingerprint256` 完全一致；`.toString()` 以 `-----BEGIN CERTIFICATE-----` 开头，`.toJSON()` 返回类型为 `string` 且与 `.toString()` 完全相等，所以把证书实例放进对象里调用 `JSON.stringify` 时，字段会被自动序列化成 PEM 文本本身（`JSON.parse` 回来 `cert` 字段等于 PEM 文本），想导出结构化字段必须自己拼对象。`ctor_invalid_input_error_codes=true` 把报错分为两类：字符串内容不是合法 PEM（如普通英文乱句或空字符串）时抛普通 `Error`，`e.code` 为 `ERR_OSSL_PEM_NO_START_LINE`（OpenSSL 找不到 BEGIN 起始行，常见于把无 PEM 头尾的裸 base64 文本或 HTML 错误页当证书读）；传 `null` 或数字 `123` 时抛 `TypeError`，`e.code` 为 `ERR_INVALID_ARG_TYPE`，说明参数类型校验发生在 PEM 解析之前；截断到 100 字节的 DER 缓冲也会抛出带 `ERR_OSSL_` 前缀错误码的 `Error`。

`subject_issuer_serial_uppercase_hex=true` 验证了 DN、序列号和自签判断：`.subject` 和 `.issuer` 是按换行符 `\n` 分隔的 RDN 多行字符串（不是单行逗号分隔；只有一个 RDN 的 CA 主题不含换行），自签测试证书含 `CN` 和 `O` 两行，`.subject === .issuer` 成立，把换行替换为 `', '` 可压成单行方便日志展示；叶子证书主题与颁发者不相等，主题是其自身域名、颁发者是测试根 CA 名称。序列号 `.serialNumber` 是不带 `0x` 前缀的大写十六进制字符串，三张证书精确分别为 `1234ABCD`、`2001`、`2222`，类型都是字符串而非十进制整数。`fingerprints_and_signature_algorithms=true` 验证三种指纹长度与格式：SHA-1 的 `.fingerprint` 长 59（20 组两位大写十六进制用冒号连接）、`.fingerprint256` 长 95（32 组）、`.fingerprint512` 长 191（64 组），三者两两字符串不同，算法字段 `.signatureAlgorithm` 为 `sha256WithRSAEncryption`、对应 OID `.signatureAlgorithmOid` 为 `1.2.840.113549.1.1.11`（程序按 OID 比较可避免名称别名歧义）。`validity_date_objects_and_fixed_day_spans=true` 区分双套日期属性：`.validFrom` 和 `.validTo` 是 OpenSSL 格式字符串（含年份和 `GMT`），而 `.validFromDate`、`.validToDate` 是标准 JavaScript `Date` 实例；固定测试证书的叶子有效期跨度精确为 1000 天、CA 和自签证书精确为 3650 天，用 `Date` 毫秒差换算天数不会踩解析字符串日期的坑。证书对象本身不检查「现在有没有过期」，实际业务要用 `Date` 显式比较时间窗口。

SAN 解析与主机名检查四行是全文最核心的排障依据。`san_flat_string_and_split_parser=true` 显示 `.subjectAltName` 是扁平字符串而非数组，本机自签证书精确为 `DNS:app.devtest.invalid, DNS:*.sub.devtest.invalid, IP Address:127.0.0.1`——各项用 `', '`（逗号加空格）分隔，IP 项前缀是 `IP Address:`（中间有空格，不是 `IP:`）；没有 SAN 扩展的根 CA 和无 SAN 证书的 `.subjectAltName` 都返回 `undefined`（不是空串也不是空数组）。用 `split(', ')` 后按前缀 `'DNS:'` 截取去掉 4 字符、按 `'IP Address:'` 截取去掉 11 字符，就能干净提取出两个 DNS 名数组和一个 IP 数组；对非字符串或 `undefined` 直接返回空分类数组最稳。`check_host_string_return_not_boolean=true` 直接展示返回值语义：精确域名匹配返回字符串 `'app.devtest.invalid'`，全大写输入也匹配成功并返回规范化小写字符串 `'app.devtest.invalid'`；通配符 SAN 命中输入子域名时返回的是规则字符串 `'*.sub.devtest.invalid'` 而不是输入主机名；失败时返回 `undefined`。匹配结果 `=== true` 恒为 `false`，用 `Boolean()` 转布尔或直接做条件判断才正确。

`check_host_wildcards_scope_and_cn_fallback=true` 覆盖了通配作用域与 CN 优先级：单层通配符 `*.sub.devtest.invalid` 不匹配多级标签前缀、不匹配缺少一层前缀的裸父域、不匹配后缀相似但边界不符的名字，且把 IP 字符串 `127.0.0.1` 传给 `checkHost` 也返回 `undefined`（尽管 SAN 里明确有这条 IP）；空字符串 `''` 返回 `undefined` 不报错。CN 与 SAN 的关系用两张对照证书实测确认：一张 CN 和 SAN 各写不同名字的证书只对 SAN 名字匹配成功、对 CN 名字返回 `undefined`（有 SAN 时忽略 CN）；完全没有 SAN 的证书则回退匹配 CN 成功返回 CN 名字、对错误名字返回 `undefined`。`check_ip_and_argument_error_codes=true` 验证 IP 专用接口：SAN 含 `127.0.0.1` 时 `checkIP` 返回字符串 `'127.0.0.1'`，其他 IPv4 地址、证书无 IP SAN（叶子证书）以及合法但未包含的 IPv6 地址 `::1` 都返回 `undefined`；但给 `checkIP` 传域名或非标准缩写 IP 字符串（如 `'127.1'`）会抛 `TypeError` 且 `e.code` 为 `ERR_INVALID_ARG_VALUE`（类型是字符串但值不是合法 IP），传 `null` 则是 `ERR_INVALID_ARG_TYPE`；`checkHost` 传 `null` 或数字同样抛 `ERR_INVALID_ARG_TYPE`。实战用 `net.isIP`（IP 返回 4 或 6，非 IP 返回 0）先分流再调对应方法，就不会被 `checkIP` 的异常打断批处理。最后一行 `verify_issued_and_private_key_checks=true` 汇总三件套基础方向：CA 自签和叶子用 CA 公钥验签为 `true`，叶子用自己公钥验签或用 CA 公钥以外的错误公钥为 `false`；`leaf.checkIssued(ca)` 为 `true` 而反向为 `false`；`checkPrivateKey` 用配对私钥 KeyObject 为 `true`、错拿 CA 私钥配叶子为 `false`；三者传入错误类型字符串参数都抛 `ERR_INVALID_ARG_TYPE`。

## 常见报错与排查对照

下表汇总使用 Node.js `X509Certificate` 做证书解析、域名匹配和密钥配对时最常见的报错与逻辑误判，按错误码或返回值特征给出修法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 构造函数抛 `ERR_OSSL_PEM_NO_START_LINE` | 传入字符串找不到 PEM 头标记：可能是裸 base64 DER、空串或下载到了 HTML 错误页 | 检查输入是否带 PEM 起止行，或直接传 DER 的 `Buffer` 让构造器解析 |
| 构造或传参报 `ERR_INVALID_ARG_TYPE` | 把 `null`、数字或 PEM 字符串传给了要求 `KeyObject` 或特定类型的参数 | 公钥先用 `.publicKey` 或 `createPublicKey`、私钥先用 `createPrivateKey` 转为 `KeyObject` |
| 域名明明匹配 `checkHost` 结果却是 false | 把返回字符串的 `checkHost` 与布尔字面量 `true` 做严格相等比较 | 改用真值判断 `if (cert.checkHost(h))` 或 `typeof ret === "string"` |
| 通配域名断言 `checkHost(h)` 等于输入 host 失败 | 通配匹配成功返回的是 SAN 通配规则字符串而非传入的完整主机名 | 通配用例断言返回值为字符串或等于预期通配模式字符串 |
| IP 在 SAN 里但 `checkHost` 返回 `undefined` | `checkHost` 只匹配 DNS 主机名（无 SAN 时回退 CN），不匹配 IP SAN 条目 | 对 IP 地址改用 `checkIP`，并先用 `net.isIP` 判断是否属于 IP 输入 |
| 批量调 `checkIP` 中途抛 `ERR_INVALID_ARG_VALUE` | 把非 IP 格式字符串传给了 `checkIP`，参数值校验直接抛异常而非返回 undefined | 调用前用 `net.isIP(s) !== 0` 过滤非 IP 输入，非 IP 输入改走 `checkHost` 或记录跳过 |
| 读 `cert.keyUsage` 拿到 `undefined` 误以为没配置用途 | 该属性实际返回 EKU OID 数组而非 KeyUsage 位掩码；证书只有 KeyUsage 扩展时它返回 undefined | 判断 TLS 服务端认证用途改查 EKU OID `1.3.6.1.5.5.7.3.1` 是否在数组中 |
| 离线读 `.issuerCertificate.subject` 报空值属性错误 | 单独 `new X509Certificate` 构造的实例不自动挂载上级证书链，该属性为 undefined | 离线自己持有 CA 证书实例，显式传 CA 实例给 `checkIssued` 和 `verify` |

## EKU 命名真相、旧字段对照与根指纹钉扎验证

进阶脚本继续纯内存验证深层字段与安全组合：`.keyUsage` 实为 EKU OID 数组而 `.ca` 反映 CA 标志，新旧两套字段键名与类型映射，离线手动建链替代 `.issuerCertificate`，两组通配开关差异，固定根 `fingerprint256` 的钉扎校验，显式时间窗口、3×3 私钥配对矩阵与严格 KeyObject 要求，以及重算 `.raw` 摘要与三种指纹互证。

```javascript
const SELF_PEM = "-----BEGIN CERTIFICATE-----\nMIIDfDCCAmSgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADA2MRwwGgYDVQQDDBNh\ncHAuZGV2dGVzdC5pbnZhbGlkMRYwFAYDVQQKDA1EZXZUaXBzIFByb2JlMB4XDTI2\nMTIyNjA4MDM0NVoXDTM2MTIyMzA4MDM0NVowNjEcMBoGA1UEAwwTYXBwLmRldnRl\nc3QuaW52YWxpZDEWMBQGA1UECgwNRGV2VGlwcyBQcm9iZTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAKpH2vBRj1PfnEa0zmCAnPMCNvsK6/FirvRO88Ij\nb95zARpKNddx8+p3tUBSIf9MgibvcaWKhOMUV6YLD9WeXs6/d2TjPXtN5e2VYFAd\nKjFEN/d5bA9kgBdUdmTFp5e6lt2i2F51fpP8YCg8Ejzne/OQX2ubY47+PaF2oG2u\nfJTkRmy/nCoZiCOUIc80hhO0yn87Oe4PaoUrokU4B1575kS0zuJu6pza0wJqa+ST\nsh5JkL4w4OQellUHU1dx3OXnFtyAl7pgaErmj0HSQ1c3hpLzFYFurSgQvn3ZQt3K\nY/QX6Hbsx1E5ktLfIyd0ZDK80sqkyEJt70XjWu+1VhVEMC8CAwEAAaOBkTCBjjAd\nBgNVHQ4EFgQUkXZ6HLN0CQLUKvmhBd7hnTAxFkowHwYDVR0jBBgwFoAUkXZ6HLN0\nCQLUKvmhBd7hnTAxFkowDwYDVR0TAQH/BAUwAwEB/zA7BgNVHREENDAyghNhcHAu\nZGV2dGVzdC5pbnZhbGlkghUqLnN1Yi5kZXZ0ZXN0LmludmFsaWSHBH8AAAEwDQYJ\nKoZIhvcNAQELBQADggEBAD5g/vyEqE9x69ITbneL0WCNpmFdKaZaOzl83FYKgs35\nWduAX8gjjO4eOwL/UpySImzzvRrR8HO56GM4MafZAOJqIo8T0gl3XSsVLuXDCqc5\noE4DMNXb11oTQD3M9lROIc27XM5DUaXXSdfmUOQf/Wnz58T+i20ljhRLUHgJBOnx\nNG05nNr3rv0NX0c2dlzToUM26UnRG7irg3eqZIHVrYciAj6V1+6l1m1bVu2UZWQV\nNr0h4Ke8n7omXGcIs6Lpz8r/bWPgI2ogch0pnDuYS95Ne7zQkYxcX+b+PA5ZuaYi\nS+lPSyrrLUfnjTj5LBQL32ahZaLV8/GRlz+QWFlX2RM=\n-----END CERTIFICATE-----\n";
const SELF_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCqR9rwUY9T35xG\ntM5ggJzzAjb7CuvxYq70TvPCI2/ecwEaSjXXcfPqd7VAUiH/TIIm73GlioTjFFem\nCw/Vnl7Ov3dk4z17TeXtlWBQHSoxRDf3eWwPZIAXVHZkxaeXupbdothedX6T/GAo\nPBI853vzkF9rm2OO/j2hdqBtrnyU5EZsv5wqGYgjlCHPNIYTtMp/OznuD2qFK6JF\nOAdee+ZEtM7ibuqc2tMCamvkk7IeSZC+MODkHpZVB1NXcdzl5xbcgJe6YGhK5o9B\n0kNXN4aS8xWBbq0oEL592ULdymP0F+h27MdROZLS3yMndGQyvNLKpMhCbe9F41rv\ntVYVRDAvAgMBAAECggEABqJYtqw2zVRqSPGaaMrEp/hvc/BvqNk+FRP5De3w2dXZ\nNnurBVh8jFIFpG/kFdzr5TXG/mVwhU2xly0vJ2oi1M3uNOa1lSw/x7XeKWuOzUSU\neaEoGKFtwXrvnJV8JhPa9N+iARbKy7E1fdvOn24qt3Pp2SNrXugri92MpTlQbpc1\n3kZQIyUfqiUpHWNh7Iyzvw9ncqDX62bx9DgWNXC+CCXNmYK822gkHZB4SfQIOih3\nDk0ENQ96JIQLO+xzU1zKqfzMNAF1lNziOLJpnos2qB9tLxJO6Lpmh081hiMq6N8c\nMcadnPIqV8tIcKH4bb6RhPWQfU9YjuPEmja/ikOnAQKBgQDmUJsgsvp6MgoTP27N\nMu+xCs+2FpiSEHsoWhb72B7btx9SwDL6N75ZOUitE7YOv8yG2zYLoFq5TMNr6ibT\nw1gtYCfJnpNo09iXrNlI6fhdxGH0J0RNxfpPopG0bh2HwnTnbXGnJtfs9AW6O0N9\npDWMZuQ0DN8+kIzaa385Jj7jIQKBgQC9RUxYS2orSwXrjIOeandEY+28lhCXVA0d\nfqR6U82nZ+b9NIPBhm54aVtxkom8Jd8sO5p28dmZhhuOqmrLICPluzss8R+WbQx0\namX2uLF4afaY4V5PTedzoZ9NMsfkemyfXFldkb1KgNeDzRGle4M0Y9gYZjvjSH0N\nnnphz9H5TwKBgFUqNVLQHAMXgdZAPI6waSXEY65niJ9qbMAtIBacgjyo6HJHFBKm\njkKcBh3KDiZCEjVD1iZSc3nVwuWivhzMPUz6I3xQoR3ASHU9u1NVATxbJAWOh5li\nvf64lLxtg4nyBByXwdEXcfzy9zM4Ouq4z/xNB9GfeOW/ufYCjhbp55NBAoGAb7yT\nf6S1/u0Bh7eilElCM+vSk/z7unryazEypM0IogXjBiSUjBFy8j8wrvHVwm+ROynM\n3N+WmN3lMupEtbo5tww7uSJ4hXPHYIrXuzn5+56C6GpUJPlW5JrL0uVhwO7NZZ89\nWtIJMAy0LqlH+6vZH3q6Pl1MibdnrDyc/1WTHl0CgYADaZM5B40nDZgeFeJ/sKrQ\nWXbUXnnZ9zGqlIatWwU4InTFynfWpzglYZUib16+qHrLLRGjPNhLjrp3q7TRZoHu\n4NfJmbpVn1EfLBZsAI+Qzyrs0/LCJ6cH9MVWx1aK2MIWESgg3ul9xjF8b34pqfL5\n6JfDSShb/ueJ4Yjx9pTLxA==\n-----END PRIVATE KEY-----\n";
const CA_PEM = "-----BEGIN CERTIFICATE-----\nMIIDHTCCAgWgAwIBAgICIAEwDQYJKoZIhvcNAQELBQAwHzEdMBsGA1UEAwwURGV2\nVGlwcyBUZXN0IFJvb3QgQ0EwHhcNMjYxMjI2MDgxMjMwWhcNMzYxMjIzMDgxMjMw\nWjAfMR0wGwYDVQQDDBREZXZUaXBzIFRlc3QgUm9vdCBDQTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAIz7GIiZLOji+UchsRi7Jp29/hsWSoxGtD30SB8d\n8/PhxSYirzWC7yL6+jFIw1Va/LY9JLfriLBaNLHUdRZbhn8r7MJQKs+vktmp+PRd\nA2Wqx8ZM5Zo+HN22YBRbBwFB0O30vV2jVDNNrqsSbXNWyd5jBCkXdId7daB5F+ZH\nkxIxFwC+FwimVkGMHnWzGqY1fm/bT6Lsg9+Bd7wmE/mzFk1FsMvjAiLCaJyPXVnu\n/uiR0VkcR5awb7Q4N1J+T+j2pOC0gXlRnX0CESTFJrQIHEYbFeqt8P2BgMgnfLft\nP61fPykG8J7gnvwsA6YZA72C1UvZ3XfqmabihhUv3BIS4VkCAwEAAaNjMGEwHQYD\nVR0OBBYEFPeFHxZ9HA0ShLuJGdRwZM2MJXhiMB8GA1UdIwQYMBaAFPeFHxZ9HA0S\nhLuJGdRwZM2MJXhiMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMA0G\nCSqGSIb3DQEBCwUAA4IBAQCDn4ANFIibMnUqD4J9exVDcFakiA2hp2eDpsG0wJEJ\nKGfNnsBSTl/eQKHvFfyWNgPheqedf8El2ms23mF9I4uMdOXObWHnvD3foZe5lTgJ\nxs/Ulvlc/uqYAFBFwtuUaV4vQ+4J4XBw/7V36NCOop3TSZAVpGHU9DY2gC2bp1j0\nBx2nKXc1Dc1dAL8MCWqqFxshxIJdSiGtQaad+fFJpq7f6hJgmuawoz85szi+43tM\ncYpKU2PBX3g9nevh+GxZDZMwVgtWsxB4iUwrHLYiUBS/jW8UwD603CWTxVQ50K5R\nZFpzkQcc/hu30OIfckjtI/hEKPdTq7sp10bYUl7AfgYm\n-----END CERTIFICATE-----\n";
const CA_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCM+xiImSzo4vlH\nIbEYuyadvf4bFkqMRrQ99EgfHfPz4cUmIq81gu8i+voxSMNVWvy2PSS364iwWjSx\n1HUWW4Z/K+zCUCrPr5LZqfj0XQNlqsfGTOWaPhzdtmAUWwcBQdDt9L1do1QzTa6r\nEm1zVsneYwQpF3SHe3WgeRfmR5MSMRcAvhcIplZBjB51sxqmNX5v20+i7IPfgXe8\nJhP5sxZNRbDL4wIiwmicj11Z7v7okdFZHEeWsG+0ODdSfk/o9qTgtIF5UZ19AhEk\nxSa0CBxGGxXqrfD9gYDIJ3y37T+tXz8pBvCe4J78LAOmGQO9gtVL2d136pmm4oYV\nL9wSEuFZAgMBAAECggEAPEInHlu6YmCBg/HWrGdx/gJzVkiU3Jhr+f8rxIEdAKUD\ni2VP1mN8q0rzHZWoSBd35L0FsMcvyZEE7O2OjlvYhQrVS8jQQ60b64VHL8uB5Da2\n5P+BNAhQdkO5lXnC6Lqk/tCZECj7mGIfwmdB+QajijZwVM/9stsGT+zyVi9JoYBP\njt3TsBlZOPHeDk6alSEEZUn0XPijXFws1m5SIiKVQLHAqllnZYOXLhf9Y5/CCvu3\n77q86rIthGcOqHfBfBqB85F+ONHPikoXrevmJbP7js87iMVRCbWqrnSzXmu4/uV6\nxLNnRQ1Bqo8eO+PVFXxqJBTnyNeaWv0MBpIKEPTEMQKBgQDCU9DQFkQf7G7CeWG/\naXi2Zyhl6+0iEp2Ge9twKSQ+FgPcNJairJterd0K6TANGg51yJdJpo4Hcyb3k238\njUwhXfslnfSR9VeLG67UmUHB+TPtsf+C2dfJtWpPPzNI0i8oytU+bIVWfMXij9DH\nI90NVNiChABsdJLYlHTVdqqBwwKBgQC5uR+zY+E7Px3On3XLWzEpNvT9nGmS0AB7\nQwp6uMpKNAyhHpvdoBdZm8uySwvhE146FaGSmOJSswGl9ely8Yt1hwGTnq47asWq\noLAS2TX7hbi/FkZNilwj5glz7C2Fuo63DBHt7LaJwFny7Rn8GpDpQzuW/3jTEBm6\n/tQ+U8TiswKBgDyInXBkrz3+iZYc950HvumbAtOVBZ5qjBV7eaTbvAV3GCa9Xvs3\np4J7yHKAp049gqmgHbh8oJujfEz86PMWFNQEEZrrNGdPNMEJk5F4WCqTdWCi5QQe\n1gBoecBL4K7bgoNDg9/ZMEP7xCzKPe/6tP5VIsitU/B089VxkV95gq2/AoGAUsqa\nvh51RjMBt51QJoIVbTkJh5DVY1QEEu602jZMPz3qr1x0wRxfrFuON4HK3uACbkQ8\nTZyHr7QKtQ/lrI7Oy2qOol7nbqdPTJvrQcvAi8p1rAFi/6gBISOn7RxIwseCXUkt\nKPIQAWJU9r0Ji1/QX5vQEaT7GKOhxMFanho7t48CgYALsCr6+9dZGOINfpYeZ/E1\nYFwRAXzPBHHTMaIUswQhrVq0mmgM7qvPbwJV6T4OwC/GIkfc02Pl03antx8pOxc8\nVVAfNFuPfxu2bUmY0mQpVZMd8S1w8JV4Fz0rBInVK9KiBk4R4jXwF1LjTFNz5ym5\naDsKZH3nOjyzGDBeIlwQcg==\n-----END PRIVATE KEY-----\n";
const LEAF_PEM = "-----BEGIN CERTIFICATE-----\nMIIDXDCCAkSgAwIBAgICIiIwDQYJKoZIhvcNAQELBQAwHzEdMBsGA1UEAwwURGV2\nVGlwcyBUZXN0IFJvb3QgQ0EwHhcNMjYxMjI2MDgxMjMxWhcNMjkwOTIxMDgxMjMx\nWjAZMRcwFQYDVQQDDA5sZWFmLm15Y2EudGVzdDCCASIwDQYJKoZIhvcNAQEBBQAD\nggEPADCCAQoCggEBAMkiVmYmygGyrl4yUB04ZLAnxU277byy9P5s4e4g10UbrEAb\nmXncA6ssz3tklEcpiWVseJwnm6uRnoEKa+YMQ9sjst1PtDchvbpCk8AS4x7JtIwD\nsQyVlV6359vn/tPJWoqmd0kEgXYY42xl5SfzI7adpl5yLy95mGHwLWPuBj3dpRc6\n5wEnhA/Tp29RerCPM/XxjeOa8IpdKWBlDe831ZZcSoJiqOQtiFULRV5ssXvYiwtN\nX/HIvmb41GGd6iEKaEhBMJS23AOIViz5Sv5yqt2cnUSDvs0QZa9WpSrWe1BKVtH9\na/YoZqGY9WRurJK5HnqzI/xSVBi4du5z0N88hXkCAwEAAaOBpzCBpDAMBgNVHRMB\nAf8EAjAAMCgGA1UdEQQhMB+CDmxlYWYubXljYS50ZXN0gg1hcHAubXljYS50ZXN0\nMB0GA1UdJQQWMBQGCCsGAQUFBwMBBggrBgEFBQcDAjALBgNVHQ8EBAMCBaAwHQYD\nVR0OBBYEFLaEupT4YFFbHzN1nkY/icwXSWtKMB8GA1UdIwQYMBaAFPeFHxZ9HA0S\nhLuJGdRwZM2MJXhiMA0GCSqGSIb3DQEBCwUAA4IBAQBXScdm9GAkSQZDluH/kkRC\ntI1WUN1ayZ8JG/trf1bas8WUiAfcTzzeM0N/EfLjXA7um+8rhu+g4wMczy38tEtq\nSgRC60mWW9wBGPc6t4RqIqvoL4ywiAsiM+TxtiAFdy4TcEMWq24boHIV2BRKCY+w\n8o10KI6SyEnilXmSkGCeAAYMauoLDYWQJ7/S+8LEpx/iRRgXhngCAoofsGD7n8Fh\nAKCMRu+IMoqR7D3n+SQwXsd3y1OqsewK7AJ+eX+alax0tk54dAOOMLqzrz7r4lAz\nrLRFh1hvdGEgiELPl/VF3DDpMHzPVQ4mLQpkl3Z1It/HPq6Z8WW8NlMnkvz/SRmW\n-----END CERTIFICATE-----\n";
const LEAF_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDJIlZmJsoBsq5e\nMlAdOGSwJ8VNu+28svT+bOHuINdFG6xAG5l53AOrLM97ZJRHKYllbHicJ5urkZ6B\nCmvmDEPbI7LdT7Q3Ib26QpPAEuMeybSMA7EMlZVet+fb5/7TyVqKpndJBIF2GONs\nZeUn8yO2naZeci8veZhh8C1j7gY93aUXOucBJ4QP06dvUXqwjzP18Y3jmvCKXSlg\nZQ3vN9WWXEqCYqjkLYhVC0VebLF72IsLTV/xyL5m+NRhneohCmhIQTCUttwDiFYs\n+Ur+cqrdnJ1Eg77NEGWvVqUq1ntQSlbR/Wv2KGahmPVkbqySuR56syP8UlQYuHbu\nc9DfPIV5AgMBAAECggEAJ3HM+N6NijS0/nMmg/x9vpAmIP8EehesdUL8MduN7Bcn\nujDPcfcEXyr8C6pna+dI8zOJGbKo1EZMC+lzzJtGKXFAUCej45YB48fPuwDZOr36\n4uSMcbfaIce2OEmwj28zCvLnfNHd47+wxh7biHCl5dfX+ziwaUKS8E4OUMUqwzHd\nxGyTfdIfzTtHocuMlpAsOlehODRs0OP0FNh36mpzF/o/T7/k0o8TKRkUuiAFnqKq\nYD3f86hICwfbeKpw7/KO90UFIRMeZxprPqx+fky0rOIq0vGu6gJXNCS9hNTjHM1x\nOaqtMc2JZmLZpuqb93s13XOvbXU5Yet5LTgTAseHgwKBgQDz/5Kqx13iMPeqwqT4\nkt+XlWDxQu2jYt4U9mf31Z/th+0VQJLtLpFmkSX8GbphOSTJaPSFgdIWVpSLYhL1\nU0LEkc8Mzpx87YMZkFcDxTL/L/SHhbPj1kRCXPv0QpiNgt3ZMgfvHDQUM3i06Pnv\nn0ryGcuii5Qz+gMrILIJ4RiRywKBgQDTBwS/XCT3GpUuHsWygVeOYmFauzH/KGrQ\nPNfBFLxqodzm/4TtuafFD96EeK2oYEFYbXLzzXw5gt/J3oKRkCcW+S6yyQ5SQRPR\n6uh3jK65wkFXml8KdyLMW9OXh6PXj1PPt0kEkzrWtYxMR03/0yYznZgp2MhtKTzl\n4021cpeNSwKBgAHXyVTO4q+lrQk2JSbXfSbY8v1/gun8Ai9oWQqvK2EQ6MKDVVjD\nREfhCsdnrlezpcp7p3UmsN6IUuDmobwGn/d6HnU7TkVHSfk0dOPLZoI064TmhqBO\n6v8RUrnakupmtaRBU3wD24TXiq7bH6AmtNs1RKt6oGjwF3wI6C9Y6uWXAoGAB2CA\nbvwWorjALEuRF6tj1ytjQdu3ZLcR/NOTq0FBUOz1nvGhwPmzfrUOT000rOUog6HX\n2eP+CrijgBgSMmp6o1f0pPVYVdHGkpkGpV86oG3FAP35gpElm0U+gVaRiLCO+nzq\nxYksDmNsUyJO/Llx5W4F6riUURSW92ZZyhUGbT8CgYAC3ps1EcpgdpIw4FiPFYYD\nJaOA1mpxFIR0ZQ8vbVpyC1n19QrIGULPSA62Vhd2aoZaFCRXrHnZ6CQS0NCX2abG\nBqLkA3lbJJGDVFTPAfzxnKfMkqod7I206adzwxNxGX6TjLAp3jUxtqR1xGag0V6z\n+bnY5RwUnfDZZyCHOjDgYQ==\n-----END PRIVATE KEY-----\n";
const CN_SAN_PEM = "-----BEGIN CERTIFICATE-----\nMIIDOTCCAiGgAwIBAgIDAJmqMA0GCSqGSIb3DQEBCwUAMCIxIDAeBgNVBAMMF2Nu\nLW9ubHkuZGV2dGVzdC5pbnZhbGlkMB4XDTI2MTIyNjA4MDkyNFoXDTM2MTIyMzA4\nMDkyNFowIjEgMB4GA1UEAwwXY24tb25seS5kZXZ0ZXN0LmludmFsaWQwggEiMA0G\nCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQC92R7nIkSr13O9Oo6UY6kfilQiCbNc\nS0ve9g+uiysOGgwNcd6DN8+27bjECoy9D0aC/gmL+3UyPIL1skf7iKDcmNRvrFYX\nurx12pCa9BjA1s06+ffE6Y8IfWprQcjVVMwgyekyle2ZVDNK4sV//l2TeRZ/UgWE\nsTUSceMoqg7B0pDtdp377WrqHSwApPpPvrK+TJ0XitWyWGCEJLhkp7IbuPCCjVU6\nJSpontoiZ2isWs+X9tduNv9c53egvOhs5YRLgrAkYDotSQkWT+DXgaF+gHesi+cB\nb6W0sF1Lp/FXjxbf2fTzJjlcbDJxudTKO+MsOobWcYyYSEkUCtB8nyfXAgMBAAGj\neDB2MB0GA1UdDgQWBBTnb8iWzX7tw1XT4EYmciEDu80RrjAfBgNVHSMEGDAWgBTn\nb8iWzX7tw1XT4EYmciEDu80RrjAPBgNVHRMBAf8EBTADAQH/MCMGA1UdEQQcMBqC\nGHNhbi1vbmx5LmRldnRlc3QuaW52YWxpZDANBgkqhkiG9w0BAQsFAAOCAQEAUQOs\nh5tGPDGBrqJQpAweOI4pu+tk0iYsM9aRIJIZvj9BTAcEPZBsrOllLn6BtpT+dl+q\nqFv6IUYzgH37atSVbfBsyRLCixU8wLOJXWswVg5KLDpn4zDyb6tbcfIIXdmOMYDI\n4fe647TLLTYNnD4gO+fXtc4qHSfenBbea9omimIBW+Ywi+tyl8jx/kIYH4PcvpG1\nh9Idz98lQ4EfdQeCtCauAHnoKQtRsEDAaobEt/wPUf86gBZfsLjevYwlB+eXZ5dG\nrkRi89Tb+8w4Bj0aJ0ykYHUgJrTiSjlwbzP27+ZEScbYpFXcfA1rsPQtWozgF14s\nzk9Bo5aDcyRfsF/Sng==\n-----END CERTIFICATE-----\n";
const NO_SAN_PEM = "-----BEGIN CERTIFICATE-----\nMIIDETCCAfmgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADAgMR4wHAYDVQQDDBVm\nYWxsYmFjay5leGFtcGxlLnRlc3QwHhcNMjYxMjI2MDgwMzQ1WhcNMzYxMjIzMDgw\nMzQ1WjAgMR4wHAYDVQQDDBVmYWxsYmFjay5leGFtcGxlLnRlc3QwggEiMA0GCSqG\nSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCsXqkN6/3eekpOw0jukQOE5b0Bi6RYGXwP\nGRsZPbBTsg5sBM/j0awtXqK3YYL8ya+7HypdsXO4RH+V7wmG4PHubgKieQFTiTm0\nohWocOKLvNKn2AxlKvAaKvd6qoeNGZaxjhDKs90ZeSc2kFpg36GxSg0tA7+lD3cj\nfKaHOKpTD+YeDtVKgmwDMTEKpO8pyj+PxXoLJuGVwYewxrOMHni/WPPaeJQTnGVH\nUP30VfQTUiKPHMLHrd6++m4aHPC9FQeaUnmTgGXJioeV47z1VrHfTqVaDjnfHr9J\n8jjRRKBtNbMJVODATrkuXYepKf9DXwLUtZPNori4ghy4+nLyh/AjAgMBAAGjUzBR\nMB0GA1UdDgQWBBSEdw/xQgE0zGVa1hWd0u/NXLXPSjAfBgNVHSMEGDAWgBSEdw/x\nQgE0zGVa1hWd0u/NXLXPSjAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUA\nA4IBAQADOYihZtA2/Fk6gzV+wkKatwx8ph/LT8itybwqprwdWJwREyG/wB2hEWAP\nWzFXHFCbUVuncQVuYaaDoQPGpKijEZdrMec3wz/mJH42CPQr9GHDIZ7sTgGLAu46\nAxlTwtZXibtlFvXJ5bX57e96oWLjwg4xAbpGvX7123YeSjntcj4RgBreB7ticHb1\nowcC3+HltwQQu+RxNPpu/GWBcATZgcBdbhsND4jbyqKOUitjJIY/aTntNmK34nLf\nqWg7yF59z5uLo2O+Vg2rlcaqhdNdHWD7IWDaqE7oVpDpSDOJ76vMxobPpPRDoAKq\n2Fm8PcTQ0jOUUN1E595d1KOHBV2Y\n-----END CERTIFICATE-----\n";
const PARTIAL_PEM = "-----BEGIN CERTIFICATE-----\nMIIDJzCCAg+gAwIBAgIBdzANBgkqhkiG9w0BAQsFADAfMR0wGwYDVQQDDBR3d3cq\nLmRldnRlc3QuaW52YWxpZDAeFw0yNjEyMjYwODMwNTdaFw0zNjEyMjMwODMwNTda\nMB8xHTAbBgNVBAMMFHd3dyouZGV2dGVzdC5pbnZhbGlkMIIBIjANBgkqhkiG9w0B\nAQEFAAOCAQ8AMIIBCgKCAQEApnmc0sgKs9I0NPptAtBtCpRoAcUtnrNyGA3OIyN1\nH2CrXbmVWyg23UZY5vL0aRxA9mGmgmhDmNK/tJDDsBvF9DXQNGyCJXrBYEVqcYTS\nHrZydjhlH5pDx2QO2TkyDZ95VUMWinW1xUbrRMgfmva4T495UCilD/u4RBjB/4FA\nE6bdDye9llGgnzSyi3K5ijlXzwD0keMrfC+bBLuaFJXeHK5MM0sfHXnIk4BF+IdP\n88l+z43Onx6gShdNUkrL/UbJea9vON4KIgViXPg8gDmUE44Zal47P7TJc8fWJJ8M\nOwJEg2+3zqQXiVhMv2z3UgS3uP7xzD95daJT/ivhRFJ1UwIDAQABo24wbDAdBgNV\nHQ4EFgQUdVk9QgABk/s9ezx9KBrxZUzheC8wHwYDVR0jBBgwFoAUdVk9QgABk/s9\nezx9KBrxZUzheC8wHwYDVR0RBBgwFoIUd3d3Ki5kZXZ0ZXN0LmludmFsaWQwCQYD\nVR0TBAIwADANBgkqhkiG9w0BAQsFAAOCAQEAPezufrHJEqPYSS6Gen2HP8CNTXOU\n2TaYRmAr045rVEkRQJGDZbixgBdkD46rcicy3m6T7AK2xM9YhQCp7VuBe8c9gX+Z\nVMktWagp4xUxTmF0dLeePmkQoBbcv5fAibq5b++dIwjlyr+7SoEnf+VQyytlKYUa\nCtXE3dUUIbkziZlSJ8TWMZtdoDvP8HbJeszi2XEZBu8GWcL3hyONdlU0oBdPKe16\nw5erhUs4WMnBHH/XmMfhkGrTHah6na93HQjQZY/RT8Uhkf+53sCFkeXb4QRBrTPb\nyjdzWry1HtRe5b6vwmewvoFHod+5BGFAmhzp6R4G30QwmrfPiunWP/V+lQ==\n-----END CERTIFICATE-----\n";

import crypto from 'node:crypto';
import net from 'node:net';

const { X509Certificate, createPrivateKey, createPublicKey } = crypto;

const selfCert = new X509Certificate(SELF_PEM);
const caCert = new X509Certificate(CA_PEM);
const leafCert = new X509Certificate(LEAF_PEM);
const cnSanCert = new X509Certificate(CN_SAN_PEM);
const noSanCert = new X509Certificate(NO_SAN_PEM);
const partialCert = new X509Certificate(PARTIAL_PEM);

const results = [];
function runCheck(key, fn) {
  try {
    results.push([key, fn() === true]);
  } catch {
    results.push([key, false]);
  }
}

function captureErr(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e;
  }
}

function isArgTypeErr(e) {
  return e !== null && e.constructor.name === 'TypeError' && e.code === 'ERR_INVALID_ARG_TYPE';
}


runCheck('adv_key_usage_prop_is_eku_oid_list', () => {
  const want = JSON.stringify(['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2']);
  return (
    caCert.keyUsage === undefined &&
    selfCert.keyUsage === undefined &&
    cnSanCert.keyUsage === undefined &&
    Array.isArray(leafCert.keyUsage) &&
    JSON.stringify(leafCert.keyUsage) === want &&
    leafCert.keyUsage.includes('1.3.6.1.5.5.7.3.1') &&
    leafCert.keyUsage.includes('1.3.6.1.5.5.7.3.2') &&
    !leafCert.keyUsage.includes('1.3.6.1.5.5.7.3.3') &&
    JSON.stringify(leafCert.toLegacyObject().ext_key_usage) === want &&
    caCert.toLegacyObject().ext_key_usage === undefined
  );
});

runCheck('adv_ca_flag_basic_constraints_boolean', () => {
  return (
    caCert.ca === true &&
    leafCert.ca === false &&
    selfCert.ca === true &&
    partialCert.ca === false &&
    typeof caCert.ca === 'boolean' &&
    typeof leafCert.ca === 'boolean' &&
    caCert.toLegacyObject().ca === true &&
    leafCert.toLegacyObject().ca === false
  );
});

runCheck('adv_modern_vs_legacy_field_types', () => {
  const leg = leafCert.toLegacyObject();
  const keysExpected = 'asn1Curve,bits,ca,exponent,ext_key_usage,fingerprint,fingerprint256,fingerprint512,infoAccess,issuer,modulus,nistCurve,pubkey,raw,serialNumber,subject,subjectaltname,valid_from,valid_to';
  return (
    Object.keys(leg).length === 19 &&
    Object.keys(leg).sort().join(',') === keysExpected &&
    leg.subjectaltname === leafCert.subjectAltName &&
    leg.subjectAltName === undefined &&
    leg.valid_from === leafCert.validFrom &&
    leg.valid_to === leafCert.validTo &&
    typeof leg.valid_from === 'string' &&
    Buffer.isBuffer(leg.pubkey) &&
    leg.pubkey.equals(leafCert.publicKey.export({ type: 'spki', format: 'der' })) &&
    !Buffer.isBuffer(leafCert.publicKey) &&
    leafCert.publicKey.type === 'public' &&
    leafCert.publicKey.asymmetricKeyType === 'rsa' &&
    leg.bits === 2048 &&
    typeof leg.modulus === 'string' &&
    typeof leg.exponent === 'string'
  );
});

runCheck('adv_issuer_cert_undefined_manual_chain', () => {
  const chainMap = new Map([[caCert.subject, caCert]]);
  const issuer = chainMap.get(leafCert.issuer);
  return (
    leafCert.issuerCertificate === undefined &&
    caCert.issuerCertificate === undefined &&
    selfCert.issuerCertificate === undefined &&
    leafCert.infoAccess === undefined &&
    caCert.infoAccess === undefined &&
    selfCert.infoAccess === undefined &&
    leafCert.issuer === caCert.subject &&
    issuer === caCert &&
    issuer !== undefined &&
    leafCert.checkIssued(issuer) === true &&
    leafCert.verify(issuer.publicKey) === true
  );
});

runCheck('adv_public_key_sign_verify_and_key_errors', () => {
  const data = Buffer.from('devtips-x509-test', 'utf8');
  const key = createPrivateKey(LEAF_KEY);
  const sig = crypto.sign('sha256', data, key);
  const badMsg = Buffer.from('devtips-x509-tampered', 'utf8');
  const pubPem = leafCert.publicKey.export({ type: 'spki', format: 'pem' });
  const pubBack = createPublicKey(pubPem);
  const eBadPem = captureErr(() => createPrivateKey('not a key'));
  const eBadType = captureErr(() => createPrivateKey(123));
  return (
    key.type === 'private' &&
    key.asymmetricKeyType === 'rsa' &&
    crypto.verify('sha256', data, leafCert.publicKey, sig) === true &&
    crypto.verify('sha256', badMsg, leafCert.publicKey, sig) === false &&
    crypto.verify('sha256', data, caCert.publicKey, sig) === false &&
    typeof pubPem === 'string' &&
    pubPem.startsWith('-----BEGIN PUBLIC KEY-----') &&
    pubBack.type === 'public' &&
    eBadPem !== null && eBadPem.code === 'ERR_OSSL_UNSUPPORTED' &&
    isArgTypeErr(eBadType)
  );
});

runCheck('adv_check_host_options_and_arg_matrix', () => {
  const nullOpts = captureErr(() => selfCert.checkHost('app.devtest.invalid', null));
  const strOpts = captureErr(() => selfCert.checkHost('app.devtest.invalid', 'x'));
  return (
    selfCert.checkHost('x.sub.devtest.invalid', { partialWildcards: false }) === '*.sub.devtest.invalid' &&
    selfCert.checkHost('x.sub.devtest.invalid', { wildcards: false }) === undefined &&
    selfCert.checkHost('app.devtest.invalid', { wildcards: false }) === 'app.devtest.invalid' &&
    selfCert.checkHost('APP.DEVTEST.INVALID', { wildcards: false }) === 'app.devtest.invalid' &&
    selfCert.checkHost('app.devtest.invalid', {}) === 'app.devtest.invalid' &&
    partialCert.checkHost('www1.devtest.invalid') === 'www*.devtest.invalid' &&
    partialCert.checkHost('www12.devtest.invalid') === 'www*.devtest.invalid' &&
    partialCert.checkHost('www1.devtest.invalid', { partialWildcards: false }) === undefined &&
    partialCert.checkHost('www1.devtest.invalid', { wildcards: false }) === undefined &&
    isArgTypeErr(nullOpts) &&
    isArgTypeErr(strOpts) &&
    typeof selfCert.checkEmail === 'function' &&
    selfCert.checkEmail('app.devtest.invalid') === undefined
  );
});

runCheck('adv_fingerprint_pin_root_verify_helper', () => {
  const expectedPin = '73:67:D6:2B:1F:26:B7:BC:1B:EB:5E:0D:B3:86:B2:79:5F:D5:25:45:A9:E6:8F:D6:D6:F5:09:4A:EA:BF:88:2B';
  const checkWithPin = (leaf, root, pin, host) => (
    root.fingerprint256 === pin &&
    root.ca === true &&
    leaf.checkIssued(root) === true &&
    leaf.verify(root.publicKey) === true &&
    typeof leaf.checkHost(host) === 'string'
  );
  return (
    caCert.fingerprint256 === expectedPin &&
    checkWithPin(leafCert, caCert, expectedPin, 'leaf.myca.test') === true &&
    checkWithPin(leafCert, caCert, expectedPin, 'app.myca.test') === true &&
    checkWithPin(leafCert, caCert, expectedPin, 'evil.myca.test') === false &&
    checkWithPin(leafCert, caCert, selfCert.fingerprint256, 'leaf.myca.test') === false &&
    checkWithPin(leafCert, selfCert, selfCert.fingerprint256, 'leaf.myca.test') === false &&
    checkWithPin(leafCert, partialCert, partialCert.fingerprint256, 'leaf.myca.test') === false
  );
});

runCheck('adv_validity_explicit_time_window_helper', () => {
  const inWindow = (cert, atMs) => atMs >= cert.validFromDate.getTime() && atMs <= cert.validToDate.getTime();
  const fromMs = leafCert.validFromDate.getTime();
  const toMs = leafCert.validToDate.getTime();
  const midMs = (fromMs + toMs) / 2;
  return (
    inWindow(leafCert, fromMs) === true &&
    inWindow(leafCert, midMs) === true &&
    inWindow(leafCert, toMs) === true &&
    inWindow(leafCert, fromMs - 1000) === false &&
    inWindow(leafCert, toMs + 1000) === false &&
    toMs - fromMs === 1000 * 86400000 &&
    caCert.validToDate.getTime() - caCert.validFromDate.getTime() === 3650 * 86400000 &&
    !('isValid' in leafCert)
  );
});

runCheck('adv_private_key_matrix_and_strict_keyobj', () => {
  const certs = [
    ['self', selfCert, createPrivateKey(SELF_KEY)],
    ['ca', caCert, createPrivateKey(CA_KEY)],
    ['leaf', leafCert, createPrivateKey(LEAF_KEY)],
  ];
  for (const [, cert] of certs) {
    for (const [, , keyObj] of certs) {
      const r = cert.checkPrivateKey(keyObj);
      if (typeof r !== 'boolean') return false;
    }
  }
  for (let i = 0; i < certs.length; i++) {
    for (let j = 0; j < certs.length; j++) {
      if (certs[i][1].checkPrivateKey(certs[j][2]) !== (i === j)) return false;
    }
  }
  const pemToPk = captureErr(() => leafCert.checkPrivateKey(LEAF_KEY));
  const pubObjToPk = captureErr(() => leafCert.checkPrivateKey(createPublicKey(LEAF_KEY)));
  const pemToVerify = captureErr(() => leafCert.verify(leafCert.publicKey.export({ type: 'spki', format: 'pem' })));
  return (
    isArgTypeErr(pemToPk) &&
    pubObjToPk !== null && pubObjToPk.constructor.name === 'TypeError' && pubObjToPk.code === 'ERR_INVALID_ARG_VALUE' &&
    isArgTypeErr(pemToVerify)
  );
});

runCheck('adv_der_hash_digest_matches_fingerprints', () => {
  const hexToColon = (hex) => hex.toUpperCase().match(/../g).join(':');
  for (const c of [selfCert, caCert, leafCert]) {
    const sha1 = crypto.createHash('sha1').update(c.raw).digest('hex');
    const sha256 = crypto.createHash('sha256').update(c.raw).digest('hex');
    const sha512 = crypto.createHash('sha512').update(c.raw).digest('hex');
    const leg = c.toLegacyObject();
    if (
      c.fingerprint !== hexToColon(sha1) ||
      c.fingerprint256 !== hexToColon(sha256) ||
      c.fingerprint512 !== hexToColon(sha512) ||
      !Buffer.isBuffer(leg.raw) ||
      !leg.raw.equals(c.raw) ||
      leg.fingerprint256 !== c.fingerprint256 ||
      new X509Certificate(c.raw).fingerprint256 !== c.fingerprint256 ||
      new X509Certificate(c.toString()).fingerprint512 !== c.fingerprint512
    ) {
      return false;
    }
  }
  return true;
});


const bad = results.filter(([, ok]) => !ok).map(([k]) => k);
if (results.length !== 10 || bad.length > 0) {
  process.stderr.write('FAILED:' + bad.join(',') + '\n');
  process.exit(1);
}
for (const [key] of results) {
  process.stdout.write(key + '=true\n');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_key_usage_prop_is_eku_oid_list=true
adv_ca_flag_basic_constraints_boolean=true
adv_modern_vs_legacy_field_types=true
adv_issuer_cert_undefined_manual_chain=true
adv_public_key_sign_verify_and_key_errors=true
adv_check_host_options_and_arg_matrix=true
adv_fingerprint_pin_root_verify_helper=true
adv_validity_explicit_time_window_helper=true
adv_private_key_matrix_and_strict_keyobj=true
adv_der_hash_digest_matches_fingerprints=true
```

前两行和第三行揭开了最容易误导人的字段命名层。`adv_key_usage_prop_is_eku_oid_list=true` 给出交叉证据：根 CA 证书虽然在 X.509 里配置了 `keyCertSign,cRLSign` 这样的 KeyUsage 位掩码扩展，但它的 `.keyUsage` 属性是 `undefined`；另外两张没有 EKU 扩展的自签测试证书 `.keyUsage` 同样是 `undefined`；只有配了 `extendedKeyUsage`（`serverAuth` 与 `clientAuth` 用途）的叶子证书返回 `Array.isArray` 为真的数组，内容精确是 `['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2']`。其中 `1.3.6.1.5.5.7.3.1` 是 `id-kp-serverAuth`（TLS 服务端认证）OID，`1.3.6.1.5.5.7.3.2` 是 `id-kp-clientAuth`（客户端认证）OID，数组包含前两个而不包含代码签名 OID `1.3.6.1.5.5.7.3.3`。同时旧对象上的 `ext_key_usage` 与 `.keyUsage` 数组完全一致，根 CA 的旧字段也是 `undefined`，彻底坐实 `.keyUsage` 底层映射的就是扩展密钥用途。`adv_ca_flag_basic_constraints_boolean=true` 显示 `.ca` 返回布尔值反映 BasicConstraints 扩展是否为 CA：根 CA、默认自签请求生成的测试证书都是 `true`，显式声明 `CA:FALSE` 的叶子证书和部分通配符测试证书都是 `false`，与旧对象的 `ca` 字段一致；判断证书能不能当签发方用看 `.ca`，判断 TLS 用途看 EKU OID，两者互不替代。`adv_modern_vs_legacy_field_types=true` 把新旧两套字段对照核实到键名和值类型：`toLegacyObject()` 返回恰好 19 个键的旧式扁平对象，排序后的键名列表与预期完全相等。混用两套接口时最容易踩的三个差异全部实测确认：其一，现代属性 `.subjectAltName` 是驼峰命名，旧键名是全小写 `.subjectaltname`，去旧对象上读驼峰键得到 `undefined`；其二，现代 `.validFrom` / `.validTo` 对应旧键 `valid_from` / `valid_to`（下划线命名且值都是字符串），只有现代属性额外提供 `Date` 对象 `validFromDate` / `validToDate`；其三，现代 `.publicKey` 是公钥 `KeyObject`（`type` 为 `'public'`、`asymmetricKeyType` 为 `'rsa'`、不是 `Buffer`），而旧键 `.pubkey` 是原始 `Buffer`，内容恰好等于 `publicKey.export` 以 `spki` 类型、`der` 格式导出的 SPKI 二进制字节。旧对象里 `bits` 是数值 2048，`modulus` 和 `exponent` 是字符串。混用 `.pubkey` 当 KeyObject 传给验签函数会报参数类型错误，这就是新旧 API 迁移时的典型暗雷。`adv_issuer_cert_undefined_manual_chain=true` 说明为什么离线解析不能依赖 `.issuerCertificate`：单独构造的自签、根 CA、叶子实例上 `.issuerCertificate` 全部严格是 `undefined`（该属性只在 TLS 会话返回的对端链对象上串联证书），测试证书里未配置的 `infoAccess` 属性也都是 `undefined`。离线要关联颁发者，应自己建立映射表（例如以根证书的 `.subject` 字符串为键建 `Map`，叶子证书的 `.issuer` 字符串恰好等于根证书 `.subject`），从表里查出根实例后再显式调用 `checkIssued` 与 `verify` 双重核对，结果都为真。

中间两行把纯密码学验签与 `checkHost` 参数细节做实。`adv_public_key_sign_verify_and_key_errors=true` 用 `createPrivateKey` 把内嵌叶子私钥 PEM 转成 `type` 为 `'private'`、`asymmetricKeyType` 为 `'rsa'` 的私钥 `KeyObject`，配合 `crypto.sign` 对一段固定消息做 SHA-256 RSA 签名：用叶子证书 `.publicKey` 调 `crypto.verify` 验签为 `true`，篡改消息内容后为 `false`，换成根 CA 的公钥验签也为 `false`，证明证书里的公钥确实对应这把测试私钥。叶子 `.publicKey` 用 `spki` / `pem` 格式导出后是以 `-----BEGIN PUBLIC KEY-----` 开头的字符串，经 `createPublicKey` 能重新还原出公钥 `KeyObject`（`type` 为 `'public'`）。错误码方面注意差异：给 `createPrivateKey` 传一段普通非 PEM 文本时，Node v26.13.1 底层 OpenSSL 抛出的是 `Error` 且 `code` 为 `ERR_OSSL_UNSUPPORTED`，**不是** `X509Certificate` 构造器的 `ERR_OSSL_PEM_NO_START_LINE`；而传数字类型参数抛 `TypeError`（`ERR_INVALID_ARG_TYPE`）。写统一异常分类器时，错误码常量应按具体调用 API 实测归类，不要跨函数硬套同一个 OpenSSL 字符串。`adv_check_host_options_and_arg_matrix=true` 把两组通配开关的差异用两张真实证书测透。我们的自签测试证书含完整单层通配 `*.sub.devtest.invalid`，另内嵌一张 SAN 为 `www*.devtest.invalid` 的**部分通配**证书（`CA:FALSE`，序列号 `'77'`）：对完整通配 `*.sub.devtest.invalid`，传 `{ partialWildcards: false }` 不影响匹配（仍返回 `'*.sub.devtest.invalid'`），传 `{ wildcards: false }` 才不匹配；而对部分通配证书，`www1.devtest.invalid` 默认匹配成功返回规则 `'www*.devtest.invalid'`，连数字位数不同的 `www12.devtest.invalid` 在默认选项下也匹配该规则，但只要传 `{ partialWildcards: false }` 或 `{ wildcards: false }` 就都返回 `undefined`。此外精确域名在 `{ wildcards: false }` 下依然匹配且大小写不敏感（大写输入返回小写规则串），空对象 `{}` 选项正常；**把 `null` 或字符串当作第二个 `options` 参数传入会直接抛 `TypeError`（`ERR_INVALID_ARG_TYPE`）**——不想传选项时直接省略第二个参数或传 `{}`，不要传 `null`。实例上的 `checkEmail` 方法存在且类型为函数，在没有邮箱 SAN 的证书上查询返回 `undefined`。

接下来两行演示可落地的安全校验组合。`adv_fingerprint_pin_root_verify_helper=true` 把根证书固定指纹硬编码成预期常量（与根证书实测 `fingerprint256` 精确相等），并组合一个离线钉扎校验函数：根证书 `fingerprint256` 等于预期 pin、`root.ca` 为真、`leaf.checkIssued(root)` 为真、`leaf.verify(root.publicKey)` 为真，且 `leaf.checkHost(域名)` 返回字符串才算通过。实测正确根加正确 pin 对叶子 SAN 里两个域名（`leaf.myca.test` 和 `app.myca.test`）都通过；换成错误域名 `evil.myca.test` 不通过；保持正确叶子但把 pin 换成别的证书指纹不通过；换用自签证书冒充根（即使同时传它自己的指纹和改过的匹配条件不满足签发关系）不通过；拿 `ca` 为 `false` 的普通证书当根也不通过。这个最小组合同时覆盖了「根身份固定 + 根是 CA + 确实签发 + 签名真实 + 域名匹配」五个条件，适合内网自管 CA 场景；对公网证书日常访问仍应依赖 TLS 默认的 `rejectUnauthorized` 信任链校验，不要把单级 `verify` 返回真当成公网信任证明。最后三行收尾时间、私钥严格参数和指纹数学定义。`adv_validity_explicit_time_window_helper=true` 用显式毫秒时间戳调用纯函数窗口判断（比较 `atMs` 是否落在 `validFromDate.getTime()` 与 `validToDate.getTime()` 之间，闭区间含边界）：起始时刻、中点、到期时刻都为真，起始前 1000 毫秒与到期后 1000 毫秒都为假，断言不依赖当前时钟所以跨多少天重跑都稳定；叶子毫秒差精确为 `1000 * 86400000`、CA 精确为 `3650 * 86400000`，且证书对象原型上不存在内置 `isValid` 方法（`'isValid' in leaf` 为假），再次印证有效期检查是调用方的责任。`adv_private_key_matrix_and_strict_keyobj=true` 跑了 3 张证书乘 3 把私钥 `KeyObject` 的完整 3×3 矩阵：返回值每次都严格是 `boolean` 类型，3 条对角线配对组合全部返回 `true`，6 个交叉不配对组合全部返回 `false`（不抛异常），正是证书私钥体检工具需要的接口行为。但参数要求极严格：把**正确的私钥 PEM 文本字符串**直接传给 `checkPrivateKey` 依然抛 `TypeError` 且码为 `ERR_INVALID_ARG_TYPE`（必须先 `createPrivateKey` 包装）；传由该私钥导出的**公钥 `KeyObject`** 则抛 `TypeError` 且码为 `ERR_INVALID_ARG_VALUE`（类型是 KeyObject 但值不是私钥）；把 PEM 公钥字符串传给 `verify` 同样抛 `ERR_INVALID_ARG_TYPE`。

最后一行 `adv_der_hash_digest_matches_fingerprints=true` 从密码学定义层面闭环了三种指纹字段：用 `crypto.createHash` 分别对 `.raw`（DER 编码字节）计算 SHA-1、SHA-256、SHA-512 十六进制摘要，转大写后每两个字符插入一个冒号，结果与 `.fingerprint`、`.fingerprint256`、`.fingerprint512` 三个字段逐一精确相等。这也从数学上解释了为什么三种指纹长度分别是 59、95、191，以及为什么拿 SHA-1 指纹字符串和 SHA-256 指纹字符串做相等比较永远不可能相等（甚至格式长度都不同）。同时验证了旧对象 `.raw` 也是等于现代 `.raw` 的 `Buffer`、旧对象 `fingerprint256` 与现代一致，从 PEM 重新解析和从 DER `Buffer` 重新解析得到的指纹都保持不变。业务做证书指纹固定时应统一选 SHA-256（`fingerprint256`）或 SHA-512，并用去冒号或直接整串规范化比较方式保持一致。

## 注意事项与适用边界

- 本文脚本与代码块中内嵌的私钥和证书均为本地离线生成的测试假数据，仅用于演示纯内存 API；生产环境切勿把真实私钥硬编码进源码或提交进仓库，应从受控文件权限或密钥管理服务读取。
- `X509Certificate.verify` 和 `checkIssued` 只验证签名与签发关系，不验证根证书是否在系统或浏览器受信根列表、不查吊销列表，也不检查有效期；公网信任判定交给 TLS 默认根链验证或明确的 pin 策略。
- 旧式 `toLegacyObject()` 与现代实例属性的键名大小写、下划线风格和值类型都不同（尤其 `pubkey` 是 SPKI Buffer 而非 KeyObject），同一项目里选定一套命名风格使用，避免跨风格混用键名。
- `subjectAltName` 是扁平字符串，适合提取 `DNS:` 和 `IP Address:` 条目；无 SAN 时是 `undefined` 而非空数组，切分前先判类型。

