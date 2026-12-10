const axios = require('axios');

function buildValidatedUrl(baseUrl) {
    try {
        if (baseUrl.includes('/../') || /\/%2e%2e\//i.test(baseUrl)) {
            throw new Error('Invalid path');
        }
        const url = new URL(baseUrl);
        const allowedDomains = ['example.com']; // add your allowed domains here
        if (!allowedDomains.includes(url.hostname)) {
            throw new Error('Invalid host');
        }
        if (!['http:', 'https:'].includes(url.protocol)) {
            throw new Error('Invalid protocol');
        }
        return url.href;
    } catch {
        throw new Error('Invalid URL');
    }
}

/**
 * A class for making HTTP requests. Not to be confused with other Http classes.
 *
 * @class Http
 */
class Http {
    /**
     * Perform a GET request.
     *
     * @param {string} url The URL to request.
     * @returns {Promise<string>} The response body.
     * @throws {Error} Throws an error if the request fails.
     */
    static async get(url) {
        try {
            const response = await axios.get(buildValidatedUrl(url), {
                headers: {
                    'User-Agent': 'cohportal',
                },
                httpsAgent: new (require('https')).Agent({
                    rejectUnauthorized: false // Equivalent to CURLOPT_SSL_VERIFYPEER and CURLOPT_SSL_VERIFYHOST = false
                })
            });

            if (response.status !== 200) {
                throw new Error(`An error was encountered when attempting to retrieve ${url}\nHTTP status code: ${response.status}`);
            }

            return response.data;
        } catch (error) {
            throw new Error(`An error occurred during the GET request: ${error.message}`);
        }
    }

    /**
     * Perform a POST request.
     *
     * @param {string} url The URL to request.
     * @param {object} [args={}] The data to send with the POST request.
     * @returns {Promise<string>} The response body.
     * @throws {Error} Throws an error if the request fails.
     */
    static async post(url, args = {}) {
        try {
            const response = await axios.post(buildValidatedUrl(url), args, {
                headers: {
                    'User-Agent': 'cohportal',
                },
                httpsAgent: new (require('https')).Agent({
                    rejectUnauthorized: false // Equivalent to CURLOPT_SSL_VERIFYPEER and CURLOPT_SSL_VERIFYHOST = false
                })
            });

            if (response.status !== 200) {
                throw new Error(`Error from remote site\n${JSON.stringify(response.data, null, 2)}`);
            }

            return response.data;
        } catch (error) {
            throw new Error(`An error occurred during the POST request: ${error.message}`);
        }
    }
}

module.exports = Http;
