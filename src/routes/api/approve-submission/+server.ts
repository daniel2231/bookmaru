import { json } from '@sveltejs/kit';
import { createClient, type PostgrestError } from '@supabase/supabase-js';
import type { RequestHandler } from './$types';
import { PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY } from '$env/static/public';

const supabase = createClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY);

const TRANSLATION_FUNCTION_URL =
	'https://gsymxzlpjdmborouiblj.supabase.co/functions/v1/bookmaru-functions';

type ApproveStep = 'validate' | 'fetch' | 'translate' | 'update' | 'unknown';

/** An error that knows which approval step failed, so the admin UI can show why. */
class ApproveError extends Error {
	constructor(
		public step: ApproveStep,
		message: string,
		public status = 500,
		public details?: string
	) {
		super(message);
	}
}

function describePostgrestError(error: PostgrestError): string {
	return [
		error.message,
		error.code && `code: ${error.code}`,
		error.details && `details: ${error.details}`,
		error.hint && `hint: ${error.hint}`
	]
		.filter(Boolean)
		.join('\n');
}

async function callTranslationFunction(
	submissionId: number,
	originalLanguage: string,
	name: string,
	description: string | null,
	recommendedBook: unknown
) {
	let response: Response;
	try {
		response = await fetch(TRANSLATION_FUNCTION_URL, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${PUBLIC_SUPABASE_ANON_KEY}`
			},
			body: JSON.stringify({
				submission_id: submissionId,
				original_language: originalLanguage,
				name,
				description,
				recommended_book: recommendedBook
			})
		});
	} catch (error) {
		throw new ApproveError(
			'translate',
			'Could not reach the translation function',
			502,
			error instanceof Error ? error.message : String(error)
		);
	}

	const body = await response.text();

	if (!response.ok) {
		throw new ApproveError(
			'translate',
			`Translation function failed (HTTP ${response.status} ${response.statusText})`,
			502,
			body.slice(0, 2000) || undefined
		);
	}

	try {
		return JSON.parse(body);
	} catch {
		throw new ApproveError(
			'translate',
			'Translation function returned a response that is not JSON',
			502,
			body.slice(0, 2000) || undefined
		);
	}
}

export const POST: RequestHandler = async ({ request }) => {
	let id: number | undefined;

	try {
		try {
			({ id } = await request.json());
		} catch {
			throw new ApproveError('validate', 'Request body is not valid JSON', 400);
		}

		if (!id) {
			throw new ApproveError('validate', 'Submission ID is required', 400);
		}

		console.log(`Approving submission with ID: ${id}`);

		// First, get the submission data to understand what needs translation
		const { data: submission, error: fetchError } = await supabase
			.from('places')
			.select('*')
			.eq('id', id)
			.single();

		if (fetchError) {
			throw new ApproveError(
				'fetch',
				fetchError.code === 'PGRST116'
					? `Submission #${id} was not found (it may have been deleted or already approved)`
					: 'Failed to fetch submission data',
				fetchError.code === 'PGRST116' ? 404 : 500,
				describePostgrestError(fetchError)
			);
		}

		// Determine what needs translation based on original_language
		const originalLanguage = submission.original_language;
		let translationData = null;

		if (originalLanguage === 'ko' || originalLanguage === 'en') {
			const name = submission[`name_${originalLanguage}`];
			const description = submission[`description_${originalLanguage}`];
			const recommendedBook = submission[`recommended_book_${originalLanguage}`];

			if (name) {
				console.log(`Translating ${originalLanguage} submission...`);
				translationData = await callTranslationFunction(
					id,
					originalLanguage,
					name,
					description,
					recommendedBook
				);
			}
		}

		// Prepare update data
		const updateData: Record<string, unknown> = {
			status: 'approved',
			updated_at: new Date().toISOString()
		};

		// Add translated content if translation was successful
		if (translationData) {
			const target = originalLanguage === 'ko' ? 'en' : 'ko';
			updateData[`name_${target}`] = translationData.name;
			if (translationData.description) {
				updateData[`description_${target}`] = translationData.description;
			}
			if (translationData.recommended_book) {
				updateData[`recommended_book_${target}`] = translationData.recommended_book;
			}
		}

		// Update the submission with approval status and translations.
		// select() lets us detect updates silently blocked by RLS (0 rows changed).
		const { data: updated, error } = await supabase
			.from('places')
			.update(updateData)
			.eq('id', id)
			.select('id');

		if (error) {
			throw new ApproveError(
				'update',
				'Failed to approve submission in database',
				500,
				describePostgrestError(error)
			);
		}

		if (!updated || updated.length === 0) {
			throw new ApproveError(
				'update',
				'Database update changed no rows',
				500,
				'The update returned 0 rows. This usually means a Row Level Security policy on "places" blocks the update for this key.'
			);
		}

		const message = translationData
			? 'Submission approved and translated successfully'
			: 'Submission approved successfully (no translation needed)';

		return json({ success: true, message, translated: !!translationData });
	} catch (err) {
		const error =
			err instanceof ApproveError
				? err
				: new ApproveError(
						'unknown',
						'Unexpected server error while approving',
						500,
						err instanceof Error ? (err.stack ?? err.message) : String(err)
					);

		console.error(`Error approving submission ${id ?? '?'} at step "${error.step}":`, error);

		return json(
			{ error: error.message, step: error.step, details: error.details },
			{ status: error.status }
		);
	}
};
